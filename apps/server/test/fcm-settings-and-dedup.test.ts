/**
 * Regression suite for server-hub ProductSettings FCM/notification toggles and post-delivery FCM dedup:
 * 1. ProductSettings defaults (`fcmEnabled: true`, `notificationsEnabled: true`), PATCH persistence, and config.json round-trip
 * 2. Server-hub `/v1/runs/stream` suppresses reply, run_error, and approval FCM pushes when `fcmEnabled` or `notificationsEnabled` is false
 * 3. `FcmPushService` records `dedupKey` only after `sent > 0`, so retries immediately after `FCM_OAUTH_FAILED` attempt delivery
 * Author: Tanner
 */
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FcmPushService,
  createOsmatServer,
  type OsmatServerHandle,
} from '../src/index.js';
import { createDetachedRunEventSink } from '../src/product-run-stream.js';
import {
  buildOsmatHomeLayout,
  ensureOsmatHomeLayout,
  readOsmatConfigOverrides,
  syncOsmatConfigFile,
} from '../src/osmat-home.js';
import { buildDefaultProductSettings } from '../src/product-store-helpers.js';

describe('Server ProductSettings FCM gating and post-delivery dedup', () => {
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

  function writeTestServiceAccount(dir: string, projectId = 'osmat-test-proj'): string {
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const saPath = join(dir, 'fcm-service-account.json');
    writeFileSync(
      saPath,
      JSON.stringify({
        type: 'service_account',
        project_id: projectId,
        private_key_id: 'key-id-test',
        private_key: privateKey,
        client_email: `firebase-adminsdk@${projectId}.iam.gserviceaccount.com`,
        token_uri: 'https://oauth2.googleapis.com/token',
      }),
      'utf8',
    );
    return saPath;
  }

  it('persists fcmEnabled and notificationsEnabled in osmat-home config.json with true defaults', () => {
    const homeDir = makeTemp('osmat-home-fcm-');
    const { defaultSettings } = buildDefaultProductSettings();
    expect(defaultSettings.fcmEnabled).toBe(true);
    expect(defaultSettings.notificationsEnabled).toBe(true);

    const layout = ensureOsmatHomeLayout(homeDir, defaultSettings);
    syncOsmatConfigFile(layout, {
      ...defaultSettings,
      fcmEnabled: false,
      notificationsEnabled: false,
    });
    const loaded = readOsmatConfigOverrides(buildOsmatHomeLayout(homeDir));
    expect(loaded?.fcmEnabled).toBe(false);
    expect(loaded?.notificationsEnabled).toBe(false);
  });

  it('retries delivery immediately after FCM_OAUTH_FAILED instead of returning skippedReason: deduplicated', async () => {
    const dataDir = makeTemp('osmat-fcm-dedup-data-');
    const secDir = makeTemp('osmat-fcm-dedup-sec-');
    const saPath = writeTestServiceAccount(secDir, 'osmat-retry-proj');

    let oauthAttempts = 0;
    let sendAttempts = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://oauth2.googleapis.com/token') {
        oauthAttempts += 1;
        if (oauthAttempts === 1) {
          return new Response(JSON.stringify({ error: 'invalid_grant' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ access_token: 'ya29.recovered-tok', expires_in: 3600 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === 'https://fcm.googleapis.com/v1/projects/osmat-retry-proj/messages:send') {
        sendAttempts += 1;
        return new Response(JSON.stringify({ name: `projects/osmat-retry-proj/messages/m-${sendAttempts}` }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('Not Found', { status: 404 });
    };

    const fcm = new FcmPushService({
      dataDir,
      serviceAccountPath: saPath,
      fetchImpl: mockFetch,
    });
    fcm.registerDevice({ token: 'valid-android-fcm-token-retry-1234567890' });

    const payload = {
      title: 'Osmat · 回复已完成',
      body: '重试测试内容',
      type: 'reply' as const,
      sessionId: 'sess_retry_1',
      runId: 'run_retry_1',
    };

    // Attempt 1 fails with FCM_OAUTH_FAILED — must NOT poison dedup cache
    const first = await fcm.sendNotification(payload);
    expect(first.ok).toBe(false);
    expect(first.error).toBe('FCM_OAUTH_FAILED');
    expect(first.sent).toBe(0);
    expect(sendAttempts).toBe(0);

    // Attempt 2 immediately within 15s must attempt delivery and succeed
    const second = await fcm.sendNotification(payload);
    expect(second.ok).toBe(true);
    expect(second.sent).toBe(1);
    expect(second.skippedReason).toBeUndefined();
    expect(sendAttempts).toBe(1);

    // Attempt 3 immediately after a successful send IS deduplicated
    const third = await fcm.sendNotification(payload);
    expect(third.ok).toBe(true);
    expect(third.sent).toBe(0);
    expect(third.skippedReason).toBe('deduplicated');
    expect(sendAttempts).toBe(1);
  });

  it('suppresses server-hub reply, error, and approval FCM pushes when fcmEnabled or notificationsEnabled is false', async () => {
    const dataDir = makeTemp('osmat-fcm-gate-data-');
    const wsDir = makeTemp('osmat-fcm-gate-ws-');
    const secDir = makeTemp('osmat-fcm-gate-sec-');
    const saPath = writeTestServiceAccount(secDir, 'osmat-gate-proj');

    const sentPayloads: Array<{ message: { data: Record<string, string> } }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (u === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'ya29.gate-tok', expires_in: 3600 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u === 'https://fcm.googleapis.com/v1/projects/osmat-gate-proj/messages:send') {
        sentPayloads.push(JSON.parse(String(init?.body ?? '{}')) as { message: { data: Record<string, string> } });
        return new Response(JSON.stringify({ name: `projects/osmat-gate-proj/messages/m-${sentPayloads.length}` }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('Not Found', { status: 404 });
    };

    let mode: 'reply' | 'error' | 'approval' = 'reply';
    let turnCounter = 0;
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
        turnCounter += 1;
        if (mode === 'error') {
          throw new Error(`simulated upstream failure ${turnCounter}`);
        }
        if (mode === 'approval' && turnCounter % 2 === 1) {
          return {
            ok: true,
            protocolUsed: 'openai-chat-completions',
            stopReason: 'tool_use',
            thinking: '',
            text: '',
            toolCalls: [{ id: `tc_${turnCounter}`, name: 'exec_shell', input: { command: 'rm -rf ./tmp-demo' } }],
            resolvedModel: req.model.id,
            resolvedProvider: 'openai',
            ttftMs: 2,
            usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        }
        const text = `回复 #${turnCounter}`;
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
      body: JSON.stringify({ token: 'valid-android-fcm-device-token-gate-1234567890' }),
    });
    const created = (await (
      await fetch(`${url}/v1/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'FCM 门控测试' }),
      })
    ).json()) as { session: { sessionId: string } };
    const sessionId = created.session.sessionId;

    const patchSettings = async (patch: Record<string, unknown>) => {
      const r = await fetch(`${url}/v1/product/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      return (await r.json()) as { ok: boolean; settings: { fcmEnabled: boolean; notificationsEnabled: boolean } };
    };

    const runStream = async (prompt: string, disableApprovals = true) => {
      const res = await fetch(`${url}/v1/runs/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, prompt, modelId: 'openai/gpt-4o', disableApprovals }),
      });
      await res.text();
      await new Promise((r) => setTimeout(r, 40));
    };

    // Disable smartPcActiveMute so only fcmEnabled / notificationsEnabled gate delivery
    await patchSettings({ smartPcActiveMute: false });

    // 1. fcmEnabled = false -> zero pushes on reply and error
    const offFcm = await patchSettings({ fcmEnabled: false });
    expect(offFcm.ok).toBe(true);
    expect(offFcm.settings.fcmEnabled).toBe(false);
    mode = 'reply';
    await runStream('reply while fcm off');
    mode = 'error';
    await runStream('error while fcm off');
    expect(sentPayloads).toHaveLength(0);

    // 2. fcmEnabled = true, notificationsEnabled = false -> zero pushes on reply and error
    const offMaster = await patchSettings({ fcmEnabled: true, notificationsEnabled: false });
    expect(offMaster.ok).toBe(true);
    expect(offMaster.settings.notificationsEnabled).toBe(false);
    mode = 'reply';
    await runStream('reply while master off');
    mode = 'error';
    await runStream('error while master off');
    expect(sentPayloads).toHaveLength(0);

    // 3. Re-enable both -> reply and error both deliver FCM pushes
    await patchSettings({ fcmEnabled: true, notificationsEnabled: true });
    mode = 'reply';
    await runStream('reply while enabled');
    mode = 'error';
    await runStream('error while enabled');
    expect(sentPayloads).toHaveLength(2);
    expect(sentPayloads[0]!.message.data.type).toBe('reply');
    expect(sentPayloads[1]!.message.data.type).toBe('alert');
  });

  it('gates approval_needed FCM pushes in createDetachedRunEventSink on fcmEnabled and notificationsEnabled', async () => {
    const sent: Array<Record<string, unknown>> = [];
    let currentSettings = { fcmEnabled: false, notificationsEnabled: true, smartPcActiveMute: false };
    const fakeRes = {
      writableEnded: false,
      write: () => true,
      end: () => {},
      on: () => {},
      off: () => {},
    } as unknown as import('node:http').ServerResponse;
    let currentAc = new AbortController();
    const fakeProductStore = {
      subscribeRunEvents: () => ({ unsubscribe: () => {} }),
      pushRunEvent: () => {},
      setPendingApproval: () => {},
      clearPendingApproval: () => {},
      getActiveRun: () => ({ abortController: currentAc }),
      getSettings: () => currentSettings,
    };
    const fakeHubStore = {
      upsertApproval: () => {},
    } as unknown as Parameters<typeof createDetachedRunEventSink>[0]['store'];
    const fakeFcmPush = {
      sendNotification: async (payload: Record<string, unknown>) => {
        sent.push(payload);
        return { ok: true, sent: 1, failed: 0, pruned: 0, message: 'ok' };
      },
    };

    const sink = createDetachedRunEventSink({
      runId: 'run_apr_gate',
      sessionId: 'sess_apr_gate',
      res: fakeRes,
      store: fakeHubStore,
      options: { productStore: fakeProductStore, fcmPush: fakeFcmPush } as unknown as Parameters<typeof createDetachedRunEventSink>[0]['options'],
    });
    const reqBase = {
      toolCallId: 'tc_1',
      toolName: 'exec_shell',
      input: { command: 'echo hi' },
      code: 'POLICY',
      reason: 'Need confirmation',
      risk: 'high' as const,
    };

    // 1. fcmEnabled: false -> no approval push
    currentAc = new AbortController();
    const w1 = sink.createApprovalWaiter(() => 1, currentAc.signal);
    const p1 = w1({ ...reqBase, toolCallId: 'tc_1' });
    await Promise.resolve();
    currentAc.abort();
    await p1;
    expect(sent).toHaveLength(0);

    // 2. notificationsEnabled: false -> no approval push
    currentAc = new AbortController();
    currentSettings = { fcmEnabled: true, notificationsEnabled: false, smartPcActiveMute: false };
    const w2 = sink.createApprovalWaiter(() => 1, currentAc.signal);
    const p2 = w2({ ...reqBase, toolCallId: 'tc_2' });
    await Promise.resolve();
    currentAc.abort();
    await p2;
    expect(sent).toHaveLength(0);

    // 3. Both enabled -> approval push sent, and cancel_approval sent on abort
    currentAc = new AbortController();
    currentSettings = { fcmEnabled: true, notificationsEnabled: true, smartPcActiveMute: false };
    const w3 = sink.createApprovalWaiter(() => 1, currentAc.signal);
    const p3 = w3({ ...reqBase, toolCallId: 'tc_3' });
    await Promise.resolve();
    currentAc.abort();
    await p3;
    expect(sent.map((p) => p.type)).toEqual(['approval', 'cancel_approval']);

    sink.cleanup();
  });
});

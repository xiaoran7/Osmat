/**
 * Regression suite for server-hub FCM per-category gating (`fcm-category-gating.test.ts`).
 * Covers:
 * 1. `PUT /v1/product/settings` persisting and `GET /v1/product/settings` returning `notifyReplies`, `notifyErrors`, `notifyApprovals`
 * 2. Legacy settings, osmat-home `config.json`, and config backups omitting those fields defaulting to `true`
 * 3. Disabled `reply`, `error`, and `approval` categories suppressing FCM HTTP v1 requests (0 requests emitted)
 * 4. `cancel_approval`, `cancel_question`, and `test` remaining exempt when `notifyApprovals` is `false`
 * Author: Tanner
 */
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  OSMAT_BACKUP_SCHEMA,
  OSMAT_BACKUP_SCHEMA_VERSION,
  buildConfigBackupBundle,
  validateConfigBackupBundle,
} from '../src/config-backup.js';
import { buildSettingsRestorePlan } from '../src/config-backup-restore-helpers.js';
import { isServerFcmPushEnabled } from '../src/fcm-push.js';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import {
  buildOsmatHomeLayout,
  ensureOsmatHomeLayout,
  readOsmatConfigOverrides,
  syncOsmatConfigFile,
} from '../src/osmat-home.js';
import { createDetachedRunEventSink, dispatchRunOutcomeFcmPush } from '../src/product-run-stream.js';
import { buildDefaultProductSettings, normalizeProductSettings } from '../src/product-settings-helpers.js';

describe('Server-hub FCM per-category notification gating', () => {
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

  function writeMockServiceAccount(dir: string, projectId = 'osmat-cat-proj'): string {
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
        private_key_id: 'key-cat-1',
        private_key: privateKey,
        client_email: `firebase-adminsdk@${projectId}.iam.gserviceaccount.com`,
        token_uri: 'https://oauth2.googleapis.com/token',
      }),
      'utf8',
    );
    return saPath;
  }

  async function createConfiguredServer(projectId = 'osmat-cat-proj') {
    const dataDir = makeTemp('osmat-fcm-cat-data-');
    const wsDir = makeTemp('osmat-fcm-cat-ws-');
    const secDir = makeTemp('osmat-fcm-cat-sec-');
    const saPath = writeMockServiceAccount(secDir, projectId);
    const sentPayloads: Array<{ message: { data: Record<string, string>; android: { priority: string } } }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'ya29.mock-cat-tok', expires_in: 3600 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`) {
        sentPayloads.push(JSON.parse(String(init?.body ?? '{}')));
        return new Response(JSON.stringify({ name: `projects/${projectId}/messages/m-${sentPayloads.length}` }), {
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
    srv.fcmPush.registerDevice({ token: 'valid-android-fcm-token-category-gate-123456' });
    return { srv, url, wsDir, sentPayloads };
  }

  it('persists notifyReplies, notifyErrors, and notifyApprovals via PUT/GET /v1/product/settings and defaults omitted legacy settings/backups to true', async () => {
    const { srv, url } = await createConfiguredServer();

    const initialRes = (await (await fetch(`${url}/v1/product/settings`)).json()) as {
      ok: boolean;
      settings: Record<string, unknown>;
    };
    expect(initialRes.ok).toBe(true);
    expect(initialRes.settings.notifyReplies).toBe(true);
    expect(initialRes.settings.notifyErrors).toBe(true);
    expect(initialRes.settings.notifyApprovals).toBe(true);

    const putRes = (await (
      await fetch(`${url}/v1/product/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ notifyReplies: false, notifyErrors: false, notifyApprovals: false }),
      })
    ).json()) as { ok: boolean; settings: Record<string, unknown> };
    expect(putRes.ok).toBe(true);
    expect(putRes.settings.notifyReplies).toBe(false);
    expect(putRes.settings.notifyErrors).toBe(false);
    expect(putRes.settings.notifyApprovals).toBe(false);

    const getRes = (await (await fetch(`${url}/v1/product/settings`)).json()) as {
      ok: boolean;
      settings: Record<string, unknown>;
    };
    expect(getRes.settings.notifyReplies).toBe(false);
    expect(getRes.settings.notifyErrors).toBe(false);
    expect(getRes.settings.notifyApprovals).toBe(false);

    // osmat-home config.json round-trip
    const homeDir = makeTemp('osmat-home-cat-');
    const layout = ensureOsmatHomeLayout(homeDir, srv.productStore.getSettings());
    syncOsmatConfigFile(layout, srv.productStore.getSettings());
    const overrides = readOsmatConfigOverrides(buildOsmatHomeLayout(homeDir));
    expect(overrides?.notifyReplies).toBe(false);
    expect(overrides?.notifyErrors).toBe(false);
    expect(overrides?.notifyApprovals).toBe(false);

    // Config backup export includes all three fields
    const exported = await buildConfigBackupBundle({
      productStore: srv.productStore,
      serverVersion: '2.6.0',
      osmatHomeDir: homeDir,
    });
    expect(exported.settings.notifyReplies).toBe(false);
    expect(exported.settings.notifyErrors).toBe(false);
    expect(exported.settings.notifyApprovals).toBe(false);

    // Legacy settings & backup omitting the three fields default to true
    const defaults = buildDefaultProductSettings().defaultSettings;
    const legacyBase = { ...defaults } as Record<string, unknown>;
    delete legacyBase.notifyReplies;
    delete legacyBase.notifyErrors;
    delete legacyBase.notifyApprovals;
    const normalizedLegacy = normalizeProductSettings(legacyBase as typeof defaults, {});
    expect(normalizedLegacy.notifyReplies).toBe(true);
    expect(normalizedLegacy.notifyErrors).toBe(true);
    expect(normalizedLegacy.notifyApprovals).toBe(true);

    const legacyBackup = validateConfigBackupBundle({
      $schema: OSMAT_BACKUP_SCHEMA,
      schemaVersion: OSMAT_BACKUP_SCHEMA_VERSION,
      settings: { notificationsEnabled: true, fcmEnabled: true },
      mcpServers: {},
      commands: [],
    });
    expect(legacyBackup.ok).toBe(true);
    if (legacyBackup.ok) {
      expect(legacyBackup.bundle.settings.notifyReplies).toBe(true);
      expect(legacyBackup.bundle.settings.notifyErrors).toBe(true);
      expect(legacyBackup.bundle.settings.notifyApprovals).toBe(true);
      const restorePlan = buildSettingsRestorePlan({
        current: srv.productStore.getSettings(),
        bundle: legacyBackup.bundle,
        providedSettingsKeys: legacyBackup.providedSettingsKeys,
        providedAutoApproveKeys: legacyBackup.providedAutoApproveKeys,
        mode: 'replace',
        redactedFields: [],
        warnings: [],
        reconfigureIssues: [],
      });
      expect(restorePlan.ok).toBe(true);
      if (restorePlan.ok) {
        expect(restorePlan.result.settingsPatch.notifyReplies).toBe(true);
        expect(restorePlan.result.settingsPatch.notifyErrors).toBe(true);
        expect(restorePlan.result.settingsPatch.notifyApprovals).toBe(true);
      }
    }
  });

  it('suppresses all 20 reply/error FCM HTTP v1 requests when disabled, while allowing enabled categories', async () => {
    const { srv, url, wsDir, sentPayloads } = await createConfiguredServer();

    await fetch(`${url}/v1/product/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        notificationsEnabled: true,
        fcmEnabled: true,
        smartPcActiveMute: false,
        notifyReplies: false,
        notifyErrors: false,
        notifyApprovals: false,
      }),
    });

    const routeOpts = {
      productStore: srv.productStore,
      workspaceDir: wsDir,
      fcmPush: srv.fcmPush,
    } as Parameters<typeof dispatchRunOutcomeFcmPush>[0];

    for (let i = 0; i < 10; i += 1) {
      dispatchRunOutcomeFcmPush(routeOpts, {
        kind: 'reply',
        aborted: false,
        sessionId: 'sess_cat',
        sessionTitle: 'Reply test',
        runId: `run-reply-disabled-${i}`,
        deltaEntries: [{ kind: 'assistant', content: `Reply ${i}` }],
      });
      dispatchRunOutcomeFcmPush(routeOpts, {
        kind: 'error',
        aborted: false,
        sessionId: 'sess_cat',
        sessionTitle: 'Error test',
        runId: `run-error-disabled-${i}`,
        errMsg: `Error ${i}`,
      });
    }
    await new Promise((r) => setTimeout(r, 60));
    expect(sentPayloads).toHaveLength(0);

    // Re-enable reply only -> reply dispatches while error stays suppressed
    await fetch(`${url}/v1/product/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notifyReplies: true, notifyErrors: false }),
    });
    dispatchRunOutcomeFcmPush(routeOpts, {
      kind: 'reply',
      aborted: false,
      sessionId: 'sess_cat',
      sessionTitle: 'Reply test',
      runId: 'run-reply-enabled-1',
      deltaEntries: [{ kind: 'assistant', content: 'Enabled reply' }],
    });
    dispatchRunOutcomeFcmPush(routeOpts, {
      kind: 'error',
      aborted: false,
      sessionId: 'sess_cat',
      sessionTitle: 'Error test',
      runId: 'run-error-still-disabled-1',
      errMsg: 'Suppressed error',
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0]!.message.data.type).toBe('reply');
  });

  it('suppresses approval FCM when notifyApprovals is false while keeping cancel_approval, cancel_question, and test exempt', async () => {
    const { srv, url, wsDir, sentPayloads } = await createConfiguredServer();

    await fetch(`${url}/v1/product/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        notificationsEnabled: true,
        fcmEnabled: true,
        smartPcActiveMute: false,
        notifyReplies: false,
        notifyErrors: false,
        notifyApprovals: false,
      }),
    });

    const settings = srv.productStore.getSettings();
    expect(isServerFcmPushEnabled(settings, 'reply')).toBe(false);
    expect(isServerFcmPushEnabled(settings, 'error')).toBe(false);
    expect(isServerFcmPushEnabled(settings, 'approval')).toBe(false);
    expect(isServerFcmPushEnabled(settings)).toBe(true);

    // Trigger approval waiter -> 0 approval pushes emitted, abort -> cancel_approval still emitted
    const fakeRes = {
      writableEnded: false,
      write: () => true,
      end: () => {},
      on: () => {},
      off: () => {},
    } as unknown as import('node:http').ServerResponse;
    const ctrl = srv.productStore.registerRun('run_appr_gated', 'sess_appr');
    const sink = createDetachedRunEventSink({
      runId: 'run_appr_gated',
      sessionId: 'sess_appr',
      res: fakeRes,
      store: srv.store,
      options: {
        productStore: srv.productStore,
        workspaceDir: wsDir,
        fcmPush: srv.fcmPush,
      } as Parameters<typeof createDetachedRunEventSink>[0]['options'],
    });
    const waiter = sink.createApprovalWaiter(() => 1, ctrl.abortController.signal);
    const decisionPromise = waiter({
      toolCallId: 'tc_gated',
      toolName: 'exec_shell',
      input: { command: 'ls' },
      code: 'POLICY',
      reason: 'Confirm',
      risk: 'high',
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(sentPayloads.filter((p) => p.message.data.type === 'approval')).toHaveLength(0);

    const approvalId = srv.productStore.getActiveRun('run_appr_gated')!.pendingApproval!.approvalId;
    ctrl.abortController.abort();
    expect((await decisionPromise).approved).toBe(false);
    sink.cleanup();
    srv.productStore.finishRun('run_appr_gated', ctrl);
    await new Promise((r) => setTimeout(r, 50));

    expect(sentPayloads.some((p) => p.message.data.type === 'cancel_approval' && p.message.data.approval_id === approvalId)).toBe(true);

    // cancel_question and test pushes remain exempt
    const cancelQuestionRes = await fetch(`${url}/v1/notifications/fcm/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'cancel_question', questionId: 'q_stale_1', sessionId: 'sess_appr' }),
    });
    expect(cancelQuestionRes.status).toBe(200);

    const testPushRes = await fetch(`${url}/v1/notifications/fcm/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Diagnostic', body: 'Test push' }),
    });
    expect(testPushRes.status).toBe(200);

    const types = sentPayloads.map((p) => p.message.data.type);
    expect(types).not.toContain('approval');
    expect(types).toContain('cancel_approval');
    expect(types).toContain('cancel_question');
    expect(types).toContain('test');
  });
});

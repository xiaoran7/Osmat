/**
 * Desktop UI Activity Tracker & Sequenced Presence Regression Suite (`desktop-activity-tracker.test.ts`).
 * Covers monotonic `seq` ordering, stale out-of-order rejection, backward compatibility without `seq`,
 * bounded `lastSeq` eviction/pruning, and FCM `pc_active` non-suppression after out-of-order reports.
 * Author: Tanner
 */
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DeviceSystemSnapshot } from '@osmat/protocol';
import {
  DesktopActivityTracker,
  createDesktopPcActivityProvider,
  resolveEffectiveDesktopActivity,
} from '../src/desktop-activity-tracker.js';
import type { DesktopSystemTelemetryService } from '../src/desktop-system-telemetry.js';
import { FcmPushService } from '../src/fcm-push.js';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { ProductStore } from '../src/product-store.js';

describe('DesktopActivityTracker monotonic seq ordering & FCM push integration', () => {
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

  it('rejects stale or duplicate seq reports without mutating activeClients and prunes expired lastSeq entries', () => {
    const tracker = new DesktopActivityTracker({ ttlMs: 1_000 });

    // 1. active: true (seq 1) -> active
    expect(tracker.recordActivity({ active: true, clientId: 'desktop-a', platform: 'desktop-web', seq: 1 }, 100)).toEqual({
      accepted: true,
      activityState: 'active',
    });

    // 2. active: false (seq 2) -> unknown
    expect(tracker.recordActivity({ active: false, clientId: 'desktop-a', platform: 'desktop-web', seq: 2 }, 150)).toEqual({
      accepted: true,
      activityState: 'unknown',
    });

    // 3. Delayed out-of-order active: true (seq 1) and duplicate (seq 2) are rejected and keep state unknown
    expect(tracker.recordActivity({ active: true, clientId: 'desktop-a', platform: 'desktop-web', seq: 1 }, 200)).toEqual({
      accepted: false,
      activityState: 'unknown',
    });
    expect(tracker.recordActivity({ active: true, clientId: 'desktop-a', platform: 'desktop-web', seq: 2 }, 220)).toEqual({
      accepted: false,
      activityState: 'unknown',
    });
    expect(tracker.getActivityState(220)).toBe('unknown');

    // 4. Higher seq (seq 3) is accepted again
    expect(tracker.recordActivity({ active: true, clientId: 'desktop-a', platform: 'desktop-web', seq: 3 }, 250)).toEqual({
      accepted: true,
      activityState: 'active',
    });

    // 5. After TTL expires, expired lastSeq entry is pruned so a new low seq is accepted
    expect(tracker.getActivityState(1_300)).toBe('unknown');
    expect(tracker.recordActivity({ active: true, clientId: 'desktop-a', platform: 'desktop-web', seq: 1 }, 1_301)).toEqual({
      accepted: true,
      activityState: 'active',
    });
  });

  it('preserves backward compatibility when seq is omitted and bounds lastSeq to MAX_TRACKED_DESKTOP_CLIENTS', () => {
    const tracker = new DesktopActivityTracker({ ttlMs: 10_000 });

    // Legacy client omitting seq continues to work normally
    expect(tracker.recordActivity({ active: true, clientId: 'legacy-1', platform: 'desktop-web' }, 100)).toEqual({
      accepted: true,
      activityState: 'active',
    });
    expect(tracker.recordActivity({ active: false, clientId: 'legacy-1', platform: 'desktop-web' }, 120)).toEqual({
      accepted: true,
      activityState: 'unknown',
    });
    expect(tracker.recordActivity({ active: true, clientId: 'legacy-1', platform: 'desktop-web' }, 140)).toEqual({
      accepted: true,
      activityState: 'active',
    });
    expect(tracker.recordActivity({ active: false, clientId: 'legacy-1', platform: 'desktop-web' }, 150)).toEqual({
      accepted: true,
      activityState: 'unknown',
    });

    // Mobile platform is still rejected and never pollutes active state
    expect(tracker.recordActivity({ active: true, clientId: 'phone-1', platform: 'android', seq: 1 }, 160)).toEqual({
      accepted: false,
      activityState: 'unknown',
    });

    // Bounding: inserting 33 distinct clients evicts client-0 from lastSeq (cap = 32)
    for (let i = 0; i < 33; i += 1) {
      expect(
        tracker.recordActivity({ active: false, clientId: `client-${i}`, platform: 'desktop-web', seq: 5 }, 200 + i),
      ).toEqual({ accepted: true, activityState: 'unknown' });
    }
    expect(
      tracker.recordActivity({ active: true, clientId: 'client-0', platform: 'desktop-web', seq: 1 }, 300),
    ).toEqual({ accepted: true, activityState: 'active' });
  });

  it('rejects out-of-order POST /v1/desktop/presence over HTTP and does not suppress mobile FCM push with pc_active', async () => {
    const dataDir = makeTemp('osmat-presence-seq-data-');
    const wsDir = makeTemp('osmat-presence-seq-ws-');
    const secDir = makeTemp('osmat-presence-seq-sec-');
    const saPath = writeMockServiceAccount(secDir, 'osmat-seq-proj', 'key-seq-1');

    const sentPayloads: Array<{ message: { data: Record<string, string> } }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (u === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'ya29.seq-tok', expires_in: 3600 }), { status: 200 });
      }
      if (u === 'https://fcm.googleapis.com/v1/projects/osmat-seq-proj/messages:send') {
        sentPayloads.push(JSON.parse(String(init?.body ?? '{}')) as { message: { data: Record<string, string> } });
        return new Response(JSON.stringify({ name: `projects/osmat-seq-proj/messages/s-${sentPayloads.length}` }), { status: 200 });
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
      body: JSON.stringify({ token: 'valid-android-fcm-device-token-seq-1234567890' }),
    });

    // 1. Newer inactive (seq: 2) lands before delayed active (seq: 1)
    const inactiveRes = (await (
      await fetch(`${url}/v1/desktop/presence`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ active: false, clientId: 'desktop-race-1', platform: 'desktop-web', focused: false, visible: false, seq: 2 }),
      })
    ).json()) as { ok: boolean; accepted: boolean; activityState: string };
    expect(inactiveRes).toMatchObject({ ok: true, accepted: true, activityState: 'unknown' });

    const staleActiveRes = (await (
      await fetch(`${url}/v1/desktop/presence`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ active: true, clientId: 'desktop-race-1', platform: 'desktop-web', focused: true, visible: true, seq: 1 }),
      })
    ).json()) as { ok: boolean; accepted: boolean; activityState: string };
    expect(staleActiveRes).toMatchObject({ ok: true, accepted: false, activityState: 'unknown' });

    // 2. Subsequent mobile push with suppressWhenPcActive=true must deliver (not skippedReason: 'pc_active')
    const pushRes = (await (
      await fetch(`${url}/v1/notifications/fcm/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Osmat · 乱序防护',
          body: '乱序 active 不应误静默手机推送',
          type: 'reply',
          sessionId: 'sess_seq',
          runId: 'run_seq_1',
          suppressWhenPcActive: true,
        }),
      })
    ).json()) as { ok: boolean; sent: number; suppressedByPcActive?: boolean; skippedReason?: string };
    expect(pushRes.ok).toBe(true);
    expect(pushRes.sent).toBe(1);
    expect(pushRes.suppressedByPcActive).toBeUndefined();
    expect(pushRes.skippedReason).toBeUndefined();
    expect(sentPayloads).toHaveLength(1);

    // 3. Backward compatibility: legacy client without seq still activates suppression
    const legacyActiveRes = (await (
      await fetch(`${url}/v1/desktop/presence`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ active: true, clientId: 'desktop-legacy-http', platform: 'desktop-web', focused: true, visible: true }),
      })
    ).json()) as { ok: boolean; accepted: boolean; activityState: string };
    expect(legacyActiveRes).toMatchObject({ ok: true, accepted: true, activityState: 'active' });

    const mutedRes = (await (
      await fetch(`${url}/v1/notifications/fcm/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Osmat · 旧客户端兼容',
          body: '省略 seq 时仍正常静默',
          type: 'reply',
          sessionId: 'sess_seq',
          runId: 'run_seq_2',
          suppressWhenPcActive: true,
        }),
      })
    ).json()) as { ok: boolean; sent: number; suppressedByPcActive?: boolean; skippedReason?: string };
    expect(mutedRes.ok).toBe(true);
    expect(mutedRes.sent).toBe(0);
    expect(mutedRes.suppressedByPcActive).toBe(true);
    expect(mutedRes.skippedReason).toBe('pc_active');
  });

  it('delivers approval, reply, and error pushes when native Windows telemetry reports idle at 15s and suppresses all 3 when active', async () => {
    const dataDir = makeTemp('osmat-win-lock-data-');
    const secDir = makeTemp('osmat-win-lock-sec-');
    const saPath = writeMockServiceAccount(secDir, 'osmat-lock-proj', 'key-lock-1');

    const store = new ProductStore(dataDir);
    let suppressWhenPcActive: boolean;
    try {
      const defaultSettings = store.getSettings();
      expect(defaultSettings.smartPcActiveMute).toBe(true);
      suppressWhenPcActive = defaultSettings.smartPcActiveMute !== false;
    } finally {
      store.close();
    }

    const sentPayloads: Array<{ message: { data: Record<string, string> } }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (u === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'ya29.lock-tok', expires_in: 3600 }), { status: 200 });
      }
      if (u === 'https://fcm.googleapis.com/v1/projects/osmat-lock-proj/messages:send') {
        sentPayloads.push(JSON.parse(String(init?.body ?? '{}')) as { message: { data: Record<string, string> } });
        return new Response(JSON.stringify({ name: `projects/osmat-lock-proj/messages/l-${sentPayloads.length}` }), { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    };

    let nativeActivityState: 'idle' | 'active' = 'idle';
    const nativeTelemetry = {
      getSnapshot: async (): Promise<DeviceSystemSnapshot> => ({
        ok: true,
        source: 'osmat-win-driver',
        hostname: 'WIN-WORKSTATION',
        osName: 'Windows',
        osVersion: '10.0.22631',
        arch: 'x64',
        activityState: nativeActivityState,
        idleSeconds: 15,
        power: { source: 'ac', batteryPct: null, charging: null },
        cpu: { model: 'Test CPU', logicalCores: 8, usagePct: 12 },
        memory: { totalBytes: 16_000_000_000, availableBytes: 8_000_000_000, usedBytes: 8_000_000_000, usedPct: 50 },
        disk: { mount: 'C:\\', totalBytes: 500_000_000_000, freeBytes: 250_000_000_000, usedBytes: 250_000_000_000, usedPct: 50 },
        version: { component: 'osmat-desktop', currentVersion: '2.11.7', latestVersion: null, upToDate: null },
        remoteDesktop: {
          openuu: { detected: false, running: false, deviceCode: null, coordUrl: null, relayUrl: null, localApiPort: null, binaryPath: null, note: null },
          sunshine: { detected: false, running: false, ports: [], note: null },
          rdp: { enabled: false, listening: false, port: null },
        },
        sampledAt: '2026-12-28T00:00:00.000Z',
        cached: false,
        staleAfterMs: 15_000,
      }),
    } as unknown as DesktopSystemTelemetryService;

    const tracker = new DesktopActivityTracker({ ttlMs: 90_000 });
    const fcm = new FcmPushService({
      dataDir,
      serviceAccountPath: saPath,
      fetchImpl: mockFetch,
      pcActivityProvider: createDesktopPcActivityProvider(nativeTelemetry, tracker),
    });
    fcm.registerDevice({ token: 'valid-android-fcm-device-token-win-lock-1234567890' });

    const pushCases = [
      { type: 'approval' as const, title: 'Osmat · 审批请求', body: '需要确认执行命令', approvalId: 'appr_lock_1', runId: 'run_lock_1' },
      { type: 'reply' as const, title: 'Osmat · 回复完成', body: '任务已完成', runId: 'run_lock_2' },
      { type: 'error' as const, title: 'Osmat · 执行异常', body: '命令执行失败', runId: 'run_lock_3' },
    ];

    // 1. Locked/disconnected Windows session reports native idle with real idleSeconds: 15 -> delivers 3/3
    nativeActivityState = 'idle';
    const idleResolved = await resolveEffectiveDesktopActivity(nativeTelemetry, tracker);
    expect(idleResolved).toMatchObject({
      ok: true,
      activityState: 'idle',
      idleSeconds: 15,
      activitySource: 'native',
    });

    for (const item of pushCases) {
      const res = await fcm.sendNotification({
        ...item,
        sessionId: 'sess_win_lock',
        suppressWhenPcActive,
      });
      expect(res.ok).toBe(true);
      expect(res.sent).toBe(1);
      expect(res.suppressedByPcActive).toBeUndefined();
      expect(res.skippedReason).toBeUndefined();
    }
    expect(sentPayloads.map((p) => p.message.data.type)).toEqual(['approval', 'reply', 'error']);

    // 2. Unlocked active Windows session reports native active with idleSeconds: 15 -> suppresses 3/3 with pc_active
    nativeActivityState = 'active';
    const activeResolved = await resolveEffectiveDesktopActivity(nativeTelemetry, tracker);
    expect(activeResolved).toMatchObject({
      ok: true,
      activityState: 'active',
      idleSeconds: 15,
      activitySource: 'native',
    });

    for (const item of pushCases) {
      const res = await fcm.sendNotification({
        ...item,
        sessionId: 'sess_win_active',
        suppressWhenPcActive,
      });
      expect(res.ok).toBe(true);
      expect(res.sent).toBe(0);
      expect(res.suppressedByPcActive).toBe(true);
      expect(res.skippedReason).toBe('pc_active');
    }
    expect(sentPayloads).toHaveLength(3);
  });
});

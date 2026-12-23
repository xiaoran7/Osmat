/**
 * Osmat v2.6.3 — Server Regression Suite for Integrated `osmat-runner`, Unified `~/.Osmat/runner/` Home,
 * PC Local Session Discovery Export, Desktop Presence & Smart PC-Active Mobile Push Suppression.
 * Author: Tanner
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { liveCodexEndpoint } from '../src/osmat-home.js';
import { handleEmbeddedAgentHubRoute } from '../src/routes-agenthub-v3.js';
import {
  AgentHubRunnerSidecarManager,
  FcmPushService,
  createOsmatServer,
  migrateLegacyRunnerConfig,
  syncRunnerGatewayHint,
} from '../src/index.js';

describe('@osmat/server v2.6.3 osmat-runner home, local session export & PC-active smart push', () => {
  const tempDirs: string[] = [];
  const makeTmp = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('rechecks the local runner after a failed probe expires and shares only concurrent probes', async () => {
    const root = makeTmp('osmat-probe-');
    const now = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    const probe = vi.fn().mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce(Response.json({ result: { host_generation: 'recovered' } }))
      .mockRejectedValueOnce(new Error('closed'));
    const sidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: root, osmatRunnerDir: root, agentHubHomeDir: root, fetchImpl: probe,
    });
    expect((await sidecar.getStatus()).running).toBe(false);
    now.mockReturnValue(14_000);
    const next = await Promise.all([sidecar.getStatus(), sidecar.getStatus()]);
    expect(next.map(status => status.hostGeneration)).toEqual(['recovered', 'recovered']);
    expect(probe).toHaveBeenCalledTimes(2);
    now.mockReturnValue(18_000);
    expect((await sidecar.getStatus()).running).toBe(false);
    expect(probe).toHaveBeenCalledTimes(3);
  });

  it('migrates legacy ~/.agenthub runner metadata losslessly into ~/.Osmat/runner/ and syncs non-secret gateway hint', async () => {
    const root = makeTmp('osmat-runner-mig-');
    const osmatHome = join(root, '.Osmat');
    const osmatRunnerDir = join(osmatHome, 'runner');
    const legacyDir = join(root, '.agenthub');
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, 'identity.json'), JSON.stringify({ device_id: 'dev-preserve-999' }), 'utf8');
    writeFileSync(join(legacyDir, 'device.json'), JSON.stringify({ device_name: 'Demo-Workstation' }), 'utf8');
    writeFileSync(join(legacyDir, 'binding.json'), JSON.stringify({ server: 'https://hub.example.test' }), 'utf8');

    const fakeBin = join(osmatRunnerDir, process.platform === 'win32' ? 'osmat-runner.exe' : 'osmat-runner');
    mkdirSync(osmatRunnerDir, { recursive: true });
    writeFileSync(fakeBin, 'stub', 'utf8');

    const sidecar = new AgentHubRunnerSidecarManager({
      runnerBinPath: fakeBin,
      defaultWorkspaceRoot: root,
      osmatRunnerDir,
      agentHubHomeDir: legacyDir,
      fetchImpl: (async () => {
        throw new Error('port closed');
      }) as typeof fetch,
    });

    const before = await sidecar.getStatus(true);
    expect(before.binaryFound).toBe(true);
    expect(before.binaryName).toContain('osmat-runner');
    expect(before.configSource).toBe('agenthub-legacy');
    expect(before.legacyMigrationAvailable).toBe(true);
    expect(before.deviceId).toBe('dev-preserve-999');
    expect(before.deviceName).toBe('Demo-Workstation');

    const migrated = sidecar.migrateLegacyConfig();
    expect(migrated.ok).toBe(true);
    expect(migrated.migratedFiles).toEqual(['identity.json', 'device.json', 'binding.json']);
    expect(migrated.skippedFiles).toEqual([]);

    // Original legacy files remain intact for safe rollback
    expect(existsSync(join(legacyDir, 'identity.json'))).toBe(true);
    expect(existsSync(join(osmatRunnerDir, 'identity.json'))).toBe(true);

    const after = await sidecar.getStatus(true);
    expect(after.configSource).toBe('osmat-home');
    expect(after.legacyMigrationAvailable).toBe(false);
    expect(after.deviceId).toBe('dev-preserve-999');
    expect(after.boundGateway).toBe('https://hub.example.test');

    // Second migration is idempotent and skips already-present files
    const second = migrateLegacyRunnerConfig(osmatHome, legacyDir);
    expect(second.migratedFiles).toEqual([]);
    expect(second.skippedFiles).toEqual(['identity.json', 'device.json', 'binding.json']);

    // Transitional upstream runner writes a newer device rename in ~/.agenthub/device.json:
    // sidecar must surface the fresher name immediately, flag migration available, and refresh ONLY device.json.
    const legacyDevPath = join(legacyDir, 'device.json');
    const newerDate = new Date(Date.now() + 5_000);
    writeFileSync(legacyDevPath, JSON.stringify({ device_name: 'Demo-Workstation-Renamed' }), 'utf8');
    utimesSync(legacyDevPath, newerDate, newerDate);

    // Strictly newer ~/.Osmat/runner/binding.json must NOT be overwritten by older legacy binding.json
    const osmatBindPath = join(osmatRunnerDir, 'binding.json');
    const osmatNewerDate = new Date(Date.now() + 8_000);
    writeFileSync(osmatBindPath, JSON.stringify({ server: 'https://osmat-primary.example.test' }), 'utf8');
    utimesSync(osmatBindPath, osmatNewerDate, osmatNewerDate);

    const drifted = await sidecar.getStatus(true);
    expect(drifted.deviceName).toBe('Demo-Workstation-Renamed');
    expect(drifted.boundGateway).toBe('https://osmat-primary.example.test');
    expect(drifted.legacyMigrationAvailable).toBe(true);

    const refreshed = sidecar.migrateLegacyConfig();
    expect(refreshed.migratedFiles).toEqual(['device.json']);
    expect(refreshed.skippedFiles).toEqual(['identity.json', 'binding.json']);

    const synced = await sidecar.getStatus(true);
    expect(synced.deviceName).toBe('Demo-Workstation-Renamed');
    expect(synced.boundGateway).toBe('https://osmat-primary.example.test');
    expect(synced.legacyMigrationAvailable).toBe(false);

    // Non-secret gateway hint written cleanly
    syncRunnerGatewayHint(osmatHome, 'https://relay.example.test/');
    const hint = JSON.parse(readFileSync(join(osmatRunnerDir, 'gateway-sync.json'), 'utf8')) as {
      gatewayUrl: string;
      source: string;
    };
    expect(hint.gatewayUrl).toBe('https://relay.example.test');
    expect(hint.source).toBe('osmat-login');
  });

  it('suppresses mobile FCM push when PC is active and smart suppression is enabled, but never suppresses explicit tests', async () => {
    const dataDir = makeTmp('osmat-fcm-presence-');
    let activity: 'active' | 'idle' | 'unknown' = 'active';
    const fetchSpy = vi.fn();

    const fcm = new FcmPushService({
      dataDir,
      homeDir: dataDir,
      env: {},
      fetchImpl: fetchSpy as unknown as typeof fetch,
      pcActivityProvider: async () => activity,
    });

    // While PC is active, regular alerts with suppressWhenPcActive=true are silently suppressed before OAuth/FCM
    const suppressed = await fcm.sendNotification({
      title: '任务完成',
      body: '桌面端正在使用，手机应静默',
      type: 'reply',
      suppressWhenPcActive: true,
    });
    expect(suppressed.ok).toBe(true);
    expect(suppressed.sent).toBe(0);
    expect(suppressed.suppressedByPcActive).toBe(true);
    expect(suppressed.skippedReason).toBe('pc_active');
    expect(fetchSpy).not.toHaveBeenCalled();

    // Explicit test push is NEVER suppressed even when PC is active (reaches service-account check honestly)
    const testRes = await fcm.sendNotification({
      title: '测试推送',
      body: '显式测试',
      type: 'test',
      suppressWhenPcActive: true,
    });
    expect(testRes.suppressedByPcActive).toBeUndefined();
    expect(testRes.error).toBe('FCM_NOT_CONFIGURED');

    // When PC goes idle, regular push proceeds past the presence gate
    activity = 'idle';
    const idleRes = await fcm.sendNotification({
      title: '任务完成',
      body: '离开电脑后应恢复推送',
      type: 'reply',
      sessionId: 'sess-dedup-1',
      suppressWhenPcActive: true,
    });
    expect(idleRes.suppressedByPcActive).toBeUndefined();
    expect(idleRes.error).toBe('FCM_NOT_CONFIGURED');

    // Identical non-test dispatch within 15s is deduplicated before hitting FCM again
    const dupRes = await fcm.sendNotification({
      title: '任务完成',
      body: '离开电脑后应恢复推送',
      type: 'reply',
      sessionId: 'sess-dedup-1',
      suppressWhenPcActive: true,
    });
    expect(dupRes.ok).toBe(true);
    expect(dupRes.skippedReason).toBe('deduplicated');
  });

  it('exposes /v1/desktop/osmat-runner/*, /v1/desktop/presence, and /v1/osmat-runner/local-sessions over HTTP', async () => {
    const dataDir = makeTmp('osmat-srv-data-');
    const wsDir = makeTmp('osmat-srv-ws-');
    const server = createOsmatServer({
      dataDir,
      workspaceDir: wsDir,
      autoStartRunner: false,
      skipAdbProbe: true,
    });
    const { url } = await server.start(0, '127.0.0.1');
    try {
      // Create a local session so /v1/osmat-runner/local-sessions exports it
      const createRes = await fetch(`${url}/v1/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '桌面端本地研发会话', workspacePath: wsDir }),
      });
      expect(createRes.ok).toBe(true);

      const localSessionsRes = await fetch(`${url}/v1/osmat-runner/local-sessions`);
      expect(localSessionsRes.ok).toBe(true);
      const localSessionsJson = (await localSessionsRes.json()) as {
        ok: boolean;
        provider: string;
        count: number;
        sessions: Array<{ provider: string; title: string; resumable: boolean }>;
      };
      expect(localSessionsJson.ok).toBe(true);
      expect(localSessionsJson.provider).toBe('osmat');
      expect(localSessionsJson.count).toBeGreaterThanOrEqual(1);
      expect(localSessionsJson.sessions.some((s) => s.title === '桌面端本地研发会话' && s.provider === 'osmat' && s.resumable)).toBe(true);

      const runnerStatusRes = await fetch(`${url}/v1/desktop/osmat-runner/status`);
      expect(runnerStatusRes.ok).toBe(true);
      const runnerStatusJson = (await runnerStatusRes.json()) as {
        ok: boolean;
        runner: { port: number; supervisedBy: string; configSource: string };
      };
      expect(runnerStatusJson.ok).toBe(true);
      expect(runnerStatusJson.runner.port).toBe(4200);
      expect(['tauri-host', 'osmat-server']).toContain(runnerStatusJson.runner.supervisedBy);

      const presenceRes = await fetch(`${url}/v1/desktop/presence`);
      expect(presenceRes.ok).toBe(true);
      const presenceJson = (await presenceRes.json()) as {
        ok: boolean;
        activityState: string;
        shouldSuppressMobilePush: boolean;
      };
      expect(presenceJson.ok).toBe(true);
      expect(['active', 'idle', 'unknown']).toContain(presenceJson.activityState);
      expect(typeof presenceJson.shouldSuppressMobilePush).toBe('boolean');
    } finally {
      await server.shutdown();
    }
  });

  it('deduplicates concurrent runner start() calls, kills timed-out child process cleanly, and reports binary_missing', async () => {
    const wsDir = makeTmp('osmat-runner-concur-');
    const offlineFetch: typeof fetch = (async () => {
      throw new Error('ECONNREFUSED');
    }) as typeof fetch;

    // 1) Missing binary + no external runner -> fails gracefully as binary_missing
    const missingSidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: wsDir,
      port: 0,
      osmatRunnerDir: join(wsDir, '.osmat-missing-runner'),
      agentHubHomeDir: join(wsDir, '.ah-missing'),
      fetchImpl: offlineFetch,
    });
    vi.spyOn(missingSidecar, 'resolveBinaryPath').mockReturnValue(null);
    const missRes = await missingSidecar.autoStartIfAvailable(wsDir);
    expect(missRes.running).toBe(false);
    expect(missRes.state).toBe('binary_missing');

    // 2) Concurrent start() deduplicates via startInFlight & kills hung child on startup timeout
    const pidLogFile = join(wsDir, 'spawned-pids.log');
    writeFileSync(
      join(wsDir, 'web'),
      `const fs = require('node:fs');\nfs.appendFileSync(${JSON.stringify(pidLogFile)}, String(process.pid) + '\\n');\nsetInterval(() => {}, 1000);\n`,
      'utf8',
    );

    const sidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: wsDir,
      runnerBinPath: process.execPath,
      port: 0,
      startupTimeoutMs: 350,
      osmatRunnerDir: join(wsDir, '.osmat-concur-runner'),
      agentHubHomeDir: join(wsDir, '.ah-home'),
      fetchImpl: offlineFetch,
    });
    try {
      const [s1, s2] = await Promise.all([sidecar.start(wsDir), sidecar.start(wsDir)]);
      expect(s1.ok).toBe(false);
      expect(s1.statusCode).toBe(502);
      expect(s2.statusCode).toBe(502);

      const loggedPids = readFileSync(pidLogFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(Number);
      expect(loggedPids).toHaveLength(1);
      let childStillAlive = true;
      try {
        process.kill(loggedPids[0]!, 0);
      } catch {
        childStillAlive = false;
      }
      expect(childStillAlive).toBe(false);

      const postTimeoutStatus = await sidecar.getStatus(true);
      expect(postTimeoutStatus.running).toBe(false);
      expect(postTimeoutStatus.pid).toBeNull();
    } finally {
      await sidecar.shutdown();
    }
  });

  it('auto-migrates legacy identity before start, passes AGENT_PLATFORM_IDENTITY + --db, and parses authenticated /api/status', async () => {
    const root = makeTmp('osmat-runner-unified-');
    const osmatHome = join(root, '.Osmat');
    const osmatRunnerDir = join(osmatHome, 'runner');
    const legacyDir = join(root, '.agenthub');
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, 'identity.json'), JSON.stringify({ device_id: 'dev-unified-777' }), 'utf8');
    writeFileSync(join(legacyDir, 'device.json'), JSON.stringify({ device_name: 'demo-pc' }), 'utf8');
    writeFileSync(join(legacyDir, 'binding.json'), JSON.stringify({ gateway: 'https://platform.example.com' }), 'utf8');
    writeFileSync(join(legacyDir, 'local-web.token'), 'tok-live-999\n', 'utf8');
    writeFileSync(join(legacyDir, 'agenthub.db'), 'sqlite-bytes', 'utf8');
    vi.stubEnv('AGENTHUB_CODEX_SHARED_STATE', undefined);
    vi.stubEnv('AGENTHUB_CODEX_REMOTE', undefined);
    vi.stubEnv('AGENTHUB_CODEX_SHARED', undefined);
    const shared = createServer(socket => socket.end());
    await new Promise<void>(resolve => shared.listen(0, '127.0.0.1', resolve));
    const address = shared.address();
    if (!address || typeof address === 'string') throw new Error('missing loopback listener');
    const endpoint = `ws://127.0.0.1:${address.port}`;
    writeFileSync(join(legacyDir, 'codex-shared.json'), JSON.stringify({ listen_url: endpoint }));

    const envLogFile = join(root, 'spawn-env.json');
    writeFileSync(
      join(root, 'web'),
      `const fs = require('node:fs');\nfs.writeFileSync(${JSON.stringify(envLogFile)}, JSON.stringify({ envIdentity: process.env.AGENT_PLATFORM_IDENTITY || null, runnerHome: process.env.OSMAT_RUNNER_HOME || null, argv: process.argv.slice(2) }));\nsetInterval(() => {}, 1000);\n`,
      'utf8',
    );

    let readyToRespond = false;
    let seenAuth = '';
    const sidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: root,
      runnerBinPath: process.execPath,
      port: 14200,
      osmatRunnerDir,
      agentHubHomeDir: legacyDir,
      startupTimeoutMs: 2_500,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        const hdrs = (init?.headers ?? {}) as Record<string, string>;
        seenAuth = hdrs.Authorization ?? '';
        if (!readyToRespond) {
          readyToRespond = existsSync(envLogFile);
          if (!readyToRespond) throw new Error('starting');
        }
        return new Response(
          JSON.stringify({
            type: 'status',
            result: {
              host_generation: 'gen-unified-1',
              remote_connected: true,
              remote_transport: 'tailnet',
              remote_endpoint: 'wss://tailnet.example:3443/v3/remote/ws',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch,
    });
    try {
      const started = await sidecar.start(root);
      expect(started.ok).toBe(true);
      expect(started.status.state).toBe('managed_running');
      expect(started.status.unifiedHomeActive).toBe(true);
      expect(started.status.configSource).toBe('osmat-home');
      expect(started.status.deviceId).toBe('dev-unified-777');
      expect(started.status.remoteConnected).toBe(true);
      expect(started.status.remoteTransport).toBe('tailnet');
      expect(started.status.hostGeneration).toBe('gen-unified-1');
      expect(seenAuth).toBe('Bearer tok-live-999');
      expect(existsSync(join(osmatRunnerDir, 'agenthub.db'))).toBe(true);

      const captured = JSON.parse(readFileSync(envLogFile, 'utf8')) as {
        envIdentity: string | null;
        runnerHome: string | null;
        argv: string[];
      };
      expect(captured.envIdentity).toBe(join(osmatRunnerDir, 'identity.json'));
      expect(captured.runnerHome).toBe(osmatRunnerDir);
      expect(captured.argv).toContain('--db');
      expect(captured.argv).toContain('--codex-remote');
      expect(captured.argv).toContain(endpoint);
      expect(captured.argv).toContain(join(osmatRunnerDir, 'agenthub.db'));
    } finally {
      shared.close();
      await sidecar.stop();
      await sidecar.shutdown();
    }
    expect(await liveCodexEndpoint(legacyDir)).toBeNull();
  });

  it('autoBindToGateway retries fallback local-web.token across ~/.Osmat/runner and ~/.agenthub on 401', async () => {
    const root = makeTmp('osmat-runner-dualtok-');
    const osmatRunnerDir = join(root, '.Osmat', 'runner');
    const legacyDir = join(root, '.agenthub');
    mkdirSync(osmatRunnerDir, { recursive: true });
    mkdirSync(legacyDir, { recursive: true });
    const OLD_TOK = '11111111111111111111111111111111';
    const LIVE_TOK = '22222222222222222222222222222222';
    writeFileSync(join(osmatRunnerDir, 'local-web.token'), `${OLD_TOK}\n`, 'utf8');
    writeFileSync(join(legacyDir, 'local-web.token'), `${LIVE_TOK}\n`, 'utf8');
    const older = new Date(Date.now() - 10_000);
    utimesSync(join(legacyDir, 'local-web.token'), older, older);

    const seenBindAuths: string[] = [];
    const sidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: root,
      port: 14201,
      osmatRunnerDir,
      agentHubHomeDir: legacyDir,
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        const auth = ((init?.headers ?? {}) as Record<string, string>).Authorization ?? '';
        if (u.endsWith('/api/status')) {
          return auth === `Bearer ${LIVE_TOK}`
            ? new Response(JSON.stringify({ type: 'status', result: { host_generation: 'gen-dualtok' } }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              })
            : new Response(JSON.stringify({ error: 'unauthorized' }), {
                status: 401,
                headers: { 'Content-Type': 'application/json' },
              });
        }
        if (u.endsWith('/')) {
          return auth === `Bearer ${LIVE_TOK}`
            ? new Response('<script>csrfToken: "abcdef0123456789abcdef0123456789"</script>', { status: 200 })
            : new Response('unauthorized', { status: 401 });
        }
        if (u.endsWith('/api/device/bind')) {
          seenBindAuths.push(auth);
          if (auth !== `Bearer ${LIVE_TOK}`) {
            return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
          }
          return new Response(JSON.stringify({ ok: true, binding: { device_id: 'dev-dual-1' } }), { status: 200 });
        }
        return new Response('{}', { status: 404 });
      }) as typeof fetch,
    });

    const bound = await sidecar.autoBindToGateway('https://hub.example.test', 'BIND-1234');
    expect(bound.ok).toBe(true);
    expect(bound.deviceId).toBe('dev-dual-1');
    expect(seenBindAuths).toEqual([`Bearer ${OLD_TOK}`, `Bearer ${LIVE_TOK}`]);

    // When every candidate token returns 401, the last Response body must stay readable (HTTP_401, not RUNNER_BIND_UNREACHABLE)
    const all401Sidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: root,
      port: 14202,
      osmatRunnerDir,
      agentHubHomeDir: legacyDir,
      fetchImpl: (async (url: string | URL | Request) => {
        const u = String(url);
        if (u.endsWith('/api/status')) {
          return new Response(JSON.stringify({ error: 'unauthorized' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (u.endsWith('/')) return new Response('unauthorized', { status: 401 });
        return new Response(JSON.stringify({ message: 'Invalid local runner token' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
    });
    const rejected = await all401Sidecar.autoBindToGateway('https://hub.example.test', 'BIND-9999');
    expect(rejected.ok).toBe(false);
    expect(rejected.error).toBe('HTTP_401');
    expect(rejected.message).toBe('Invalid local runner token');
  });

  it('enforces single-supervisor guard under OSMAT_RUNNER_SUPERVISED_BY_HOST=1 and reports port conflict ahead of host guard', async () => {
    const root = makeTmp('osmat-runner-host-guard-');
    const osmatRunnerDir = join(root, '.Osmat', 'runner');
    mkdirSync(osmatRunnerDir, { recursive: true });
    const pidLogFile = join(root, 'unexpected-spawn.log');
    writeFileSync(
      join(root, 'web'),
      `const fs = require('node:fs');\nfs.appendFileSync(${JSON.stringify(pidLogFile)}, String(process.pid) + '\\n');\nsetInterval(() => {}, 1000);\n`,
      'utf8',
    );
    vi.stubEnv('OSMAT_RUNNER_SUPERVISED_BY_HOST', '1');

    let mode: 'offline' | 'decoy' | 'runner' = 'offline';
    const sidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: root,
      runnerBinPath: process.execPath,
      port: 14203,
      osmatRunnerDir,
      agentHubHomeDir: join(root, '.agenthub'),
      fetchImpl: (async (url: string | URL | Request) => {
        if (mode === 'offline') throw new Error('ECONNREFUSED');
        if (mode === 'decoy') {
          return new Response('<html>decoy</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
        }
        if (String(url).endsWith('/api/status')) {
          return Response.json({ type: 'status', result: { host_generation: 'tauri-host-gen' } });
        }
        return new Response('{}', { status: 404 });
      }) as typeof fetch,
    });

    const startSpy = vi.spyOn(sidecar, 'start');
    const autoStatus = await sidecar.autoStartIfAvailable(root);
    expect(autoStatus.running).toBe(false);
    expect(autoStatus.supervisedBy).toBe('tauri-host');
    expect(startSpy).not.toHaveBeenCalled();

    const blocked = await sidecar.start(root);
    expect(blocked.ok).toBe(false);
    expect(blocked.statusCode).toBe(409);
    expect(blocked.error).toBe('RUNNER_SUPERVISED_BY_HOST');
    expect(blocked.status.supervisedBy).toBe('tauri-host');
    expect(existsSync(pidLogFile)).toBe(false);

    // Port conflict must take precedence over RUNNER_SUPERVISED_BY_HOST so users see the actual conflict
    mode = 'decoy';
    const conflict = await sidecar.start(root);
    expect(conflict.ok).toBe(false);
    expect(conflict.statusCode).toBe(409);
    expect(conflict.error).toBe('RUNNER_PORT_CONFLICT');
    expect(existsSync(pidLogFile)).toBe(false);

    mode = 'runner';
    const reused = await sidecar.start(root);
    expect(reused.ok).toBe(true);
    expect(reused.statusCode).toBe(200);
    expect(reused.status.state).toBe('external_running');
    expect(reused.status.pid).toBeNull();
    expect(reused.status.supervisedBy).toBe('tauri-host');
    expect(existsSync(pidLogFile)).toBe(false);

    const stopRes = await sidecar.stop();
    expect(stopRes.ok).toBe(false);
    expect(stopRes.statusCode).toBe(409);
    expect(stopRes.error).toBe('EXTERNAL_RUNNER_PROTECTED');
  });

  it('autoBindToGateway waits past 2.5s under OSMAT_RUNNER_SUPERVISED_BY_HOST=1 and succeeds when runner comes online at 3.1s', async () => {
    const root = makeTmp('osmat-runner-boot-wait-');
    const osmatRunnerDir = join(root, '.Osmat', 'runner');
    mkdirSync(osmatRunnerDir, { recursive: true });
    vi.stubEnv('OSMAT_RUNNER_SUPERVISED_BY_HOST', '1');

    const startedAt = Date.now();
    const sidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: root,
      port: 14204,
      osmatRunnerDir,
      agentHubHomeDir: join(root, '.agenthub'),
      hostSupervisedWaitMs: 9_000,
      fetchImpl: (async (url: string | URL | Request) => {
        const u = String(url);
        if (Date.now() - startedAt < 3_100) {
          throw new Error('ECONNREFUSED');
        }
        if (u.endsWith('/api/status')) {
          return Response.json({ type: 'status', result: { host_generation: 'cold-boot-gen' } });
        }
        if (u.endsWith('/')) {
          return new Response('<script>csrfToken: "abcdef0123456789abcdef0123456789"</script>', { status: 200 });
        }
        if (u.endsWith('/api/device/bind')) {
          return Response.json({ ok: true, binding: { device_id: 'dev-boot-wait-3100' } });
        }
        return new Response('{}', { status: 404 });
      }) as typeof fetch,
    });

    const bound = await sidecar.autoBindToGateway('https://hub.example.test', 'BIND-3100');
    expect(bound.ok).toBe(true);
    expect(bound.deviceId).toBe('dev-boot-wait-3100');
    expect(bound.status.state).toBe('external_running');
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(3_050);
  }, 10_000);

  it('rejects non-runner HTTP occupants (including generic {ok:true}) with RUNNER_PORT_CONFLICT while protecting genuine runners', async () => {
    const root = makeTmp('osmat-runner-conflict-');
    const osmatRunnerDir = join(root, '.Osmat', 'runner');
    const legacyDir = join(root, '.agenthub');
    mkdirSync(osmatRunnerDir, { recursive: true });
    const fakeBin = join(osmatRunnerDir, process.platform === 'win32' ? 'osmat-runner.exe' : 'osmat-runner');
    writeFileSync(fakeBin, 'stub', 'utf8');

    const decoyCases: Array<{ name: string; buildResponse: () => Response }> = [
      {
        name: 'HTML 200',
        buildResponse: () => new Response('<html><body>Decoy App</body></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        }),
      },
      {
        name: 'non-runner JSON 200',
        buildResponse: () => new Response(JSON.stringify({ service: 'unrelated-api', healthy: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      },
      {
        name: 'generic {ok:true} JSON health check',
        buildResponse: () => new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      },
      {
        name: 'HTML 401',
        buildResponse: () => new Response('<h1>Unauthorized</h1>', {
          status: 401,
          headers: { 'Content-Type': 'text/html' },
        }),
      },
      {
        name: 'non-runner 404',
        buildResponse: () => new Response('Not Found', {
          status: 404,
          headers: { 'Content-Type': 'text/plain' },
        }),
      },
      {
        name: 'non-runner 500',
        buildResponse: () => new Response('Internal Server Error', {
          status: 500,
          headers: { 'Content-Type': 'text/plain' },
        }),
      },
    ];

    for (const tc of decoyCases) {
      const sidecar = new AgentHubRunnerSidecarManager({
        runnerBinPath: fakeBin,
        port: 14210,
        defaultWorkspaceRoot: root,
        osmatRunnerDir,
        agentHubHomeDir: legacyDir,
        fetchImpl: (async () => tc.buildResponse()) as typeof fetch,
      });
      const status = await sidecar.getStatus(true);
      expect(status.state, tc.name).toBe('stopped');
      expect(status.running, tc.name).toBe(false);
      expect(status.lastError, tc.name).toContain('127.0.0.1:14210');

      const started = await sidecar.start(root);
      expect(started.ok, tc.name).toBe(false);
      expect(started.statusCode, tc.name).toBe(409);
      expect(started.error, tc.name).toBe('RUNNER_PORT_CONFLICT');

      const stopped = await sidecar.stop();
      expect(stopped.ok, tc.name).toBe(true);
      expect(stopped.statusCode, tc.name).toBe(200);
    }

    const genuineCases: Array<{ name: string; buildResponse: () => Response }> = [
      {
        name: 'genuine runner JSON 200',
        buildResponse: () => new Response(
          JSON.stringify({ type: 'status', result: { host_generation: 'gen-ext-1', remote_connected: true } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      },
      {
        name: 'genuine runner JSON 401',
        buildResponse: () => new Response(
          JSON.stringify({ error: 'unauthorized' }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        ),
      },
      {
        name: 'genuine runner JSON 403 csrf_required',
        buildResponse: () => new Response(
          JSON.stringify({ error: 'csrf_required' }),
          { status: 403, headers: { 'Content-Type': 'application/json' } },
        ),
      },
    ];

    for (const tc of genuineCases) {
      const sidecar = new AgentHubRunnerSidecarManager({
        runnerBinPath: fakeBin,
        port: 14211,
        defaultWorkspaceRoot: root,
        osmatRunnerDir,
        agentHubHomeDir: legacyDir,
        fetchImpl: (async () => tc.buildResponse()) as typeof fetch,
      });
      const status = await sidecar.getStatus(true);
      expect(status.state, tc.name).toBe('external_running');
      expect(status.running, tc.name).toBe(true);
      expect(status.lastError, tc.name).toBeNull();

      const stopped = await sidecar.stop();
      expect(stopped.ok, tc.name).toBe(false);
      expect(stopped.statusCode, tc.name).toBe(409);
      expect(stopped.error, tc.name).toBe('EXTERNAL_RUNNER_PROTECTED');
    }
  });

  it('fails fast with 409 RUNNER_PORT_CONFLICT on decoy port and 409 RUNNER_NOT_RUNNING when host-supervised stopped without minting binding codes or polling', async () => {
    const root = makeTmp('osmat-autobind-fastfail-');
    const osmatRunnerDir = join(root, '.Osmat', 'runner');
    mkdirSync(osmatRunnerDir, { recursive: true });
    vi.stubEnv('OSMAT_RUNNER_SUPERVISED_BY_HOST', '1');

    let mode: 'decoy' | 'stopped' = 'decoy';
    const probeSpy = vi.fn(async () => {
      if (mode === 'stopped') throw new Error('ECONNREFUSED');
      return new Response('<html>decoy</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
    });
    const sidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: root,
      port: 14212,
      osmatRunnerDir,
      agentHubHomeDir: join(root, '.agenthub'),
      hostSupervisedWaitMs: 9_000,
      fetchImpl: probeSpy as unknown as typeof fetch,
    });

    // 1) Direct autoBindToGateway on decoy server returns 409 RUNNER_PORT_CONFLICT on first probe (0 retries)
    const direct = await sidecar.autoBindToGateway('https://hub.example.test', 'BIND-FAST');
    expect(direct.ok).toBe(false);
    expect(direct.statusCode).toBe(409);
    expect(direct.error).toBe('RUNNER_PORT_CONFLICT');
    expect(direct.status.portOccupiedByOther).toBe(true);
    expect(probeSpy).toHaveBeenCalledTimes(1);

    // 2) POST /v1/desktop/osmat-runner/auto-bind returns 409 before minting any cloud binding code
    const createDeviceBindingCode = vi.fn();
    const httpSrv = createHttpServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      void handleEmbeddedAgentHubRoute(req, res, reqUrl, {
        workspaceBrowser: {} as never,
        productStore: {} as never,
        runnerSidecar: sidecar,
        agentHubClient: {
          getStatusSummary: () => ({ configured: true, hasAuth: true, baseUrl: 'https://hub.example.test', authFingerprint: 'fp-1' }),
          createDeviceBindingCode,
        } as never,
      });
    });
    await new Promise<void>((resolve) => httpSrv.listen(0, '127.0.0.1', resolve));
    const addr = httpSrv.address();
    if (!addr || typeof addr === 'string') throw new Error('missing http listener');
    const base = `http://127.0.0.1:${addr.port}`;
    try {
      probeSpy.mockClear();
      const conflictRes = await fetch(`${base}/v1/desktop/osmat-runner/auto-bind`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const conflictJson = (await conflictRes.json()) as { ok: boolean; error?: string; status?: { portOccupiedByOther?: boolean } };
      expect(conflictRes.status).toBe(409);
      expect(conflictJson.ok).toBe(false);
      expect(conflictJson.error).toBe('RUNNER_PORT_CONFLICT');
      expect(conflictJson.status?.portOccupiedByOther).toBe(true);
      expect(probeSpy).toHaveBeenCalledTimes(1);
      expect(createDeviceBindingCode).not.toHaveBeenCalled();

      mode = 'stopped';
      probeSpy.mockClear();
      const stoppedRes = await fetch(`${base}/v1/desktop/osmat-runner/auto-bind`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const stoppedJson = (await stoppedRes.json()) as { ok: boolean; error?: string };
      expect(stoppedRes.status).toBe(409);
      expect(stoppedJson.ok).toBe(false);
      expect(stoppedJson.error).toBe('RUNNER_NOT_RUNNING');
      expect(probeSpy).toHaveBeenCalledTimes(1);
      expect(createDeviceBindingCode).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) => httpSrv.close(() => resolve()));
    }
  });
});

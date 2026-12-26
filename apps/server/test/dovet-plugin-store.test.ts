/**
 * Unit & integration tests for DovetPluginStore origin-bound credentials, legacy config compatibility,
 * atomic updateConfig staging, and invalid OSMAT_DOVET_URL resilience (`dovet-plugin-store.test.ts`).
 * Author: Tanner
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DovetPluginStore, createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { handleDovetPluginRoute } from '../src/routes-dovet-plugin.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

describe('DovetPluginStore origin binding, atomic updates & env URL resilience', () => {
  const servers: OsmatServerHandle[] = [];
  const rawServers: Server[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.shutdown();
    while (rawServers.length > 0) {
      const s = rawServers.pop()!;
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  function makeDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('withholds saved authCode when local config or OSMAT_DOVET_URL switches origin and sends zero Authorization headers', async () => {
    const dataDir = makeDir('osmat-dovet-origin-data-');
    const wsDir = makeDir('osmat-dovet-origin-ws-');
    const localDir = makeDir('osmat-dovet-origin-local-');
    const localCfgPath = join(localDir, 'config.json');

    writeFileSync(localCfgPath, JSON.stringify({ server_url: 'https://relay-a.example.com' }), 'utf8');

    const seenRequests: Array<{ url: string; auth: string | null }> = [];
    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
      dovetLocalConfigPaths: [localCfgPath],
      fetchImpl: (async (input, init) => {
        const hdrs = (init?.headers ?? {}) as Record<string, string>;
        seenRequests.push({ url: String(input), auth: hdrs.Authorization ?? null });
        return new Response(
          JSON.stringify({ code: 200, result: { rooms: [{ room: 'osmat', count: 0 }] } }),
          { status: 200 },
        );
      }) as typeof fetch,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // Save authCode bound to discovered origin A (no explicit serverUrl override)
    const patchRes = await fetch(`${url}/v1/plugins/dovet/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: true, authCode: 'secret-token-for-origin-A' }),
    });
    expect(patchRes.status).toBe(200);

    // Same-origin request includes Bearer token
    seenRequests.length = 0;
    const roomsA = await fetch(`${url}/v1/plugins/dovet/rooms`);
    expect(roomsA.status).toBe(200);
    expect(seenRequests).toEqual([
      { url: 'https://relay-a.example.com/rooms', auth: 'Bearer secret-token-for-origin-A' },
    ]);

    // Switch local config externally from origin A to origin B
    writeFileSync(localCfgPath, JSON.stringify({ server_url: 'https://relay-b.example.com' }), 'utf8');

    seenRequests.length = 0;
    const roomsB = await fetch(`${url}/v1/plugins/dovet/rooms`);
    expect(roomsB.status).toBe(200);
    expect(seenRequests).toEqual([
      { url: 'https://relay-b.example.com/rooms', auth: null },
    ]);

    // Env origin switch also withholds stored authCode
    const envDataDir = makeDir('osmat-dovet-env-switch-');
    const env: NodeJS.ProcessEnv = { OSMAT_DOVET_URL: 'https://relay-env-a.example.com' };
    const envStore = new DovetPluginStore({ dataDir: envDataDir, localConfigPaths: [], env });
    envStore.updateConfig({ enabled: true, authCode: 'env-bound-secret-A' });
    expect(envStore.resolveEffectiveConnection().authCode).toBe('env-bound-secret-A');

    env.OSMAT_DOVET_URL = 'https://relay-env-b.example.com';
    const effEnvB = envStore.resolveEffectiveConnection();
    expect(effEnvB.serverUrl).toBe('https://relay-env-b.example.com');
    expect(effEnvB.authCode).toBe('');

    // Subsequent unrelated PATCH clears stale authCode bound to origin A
    envStore.updateConfig({ senderName: 'UpdatedHost' });
    expect(envStore.getRawConfig().authCode).toBe('');
    const persisted = JSON.parse(readFileSync(join(envDataDir, 'dovet-plugin.json'), 'utf8')) as Record<string, unknown>;
    expect(persisted.authCode).toBe('');
    expect(persisted.credentialOrigin).toBe('');
  });

  it('migrates legacy dovet-plugin.json only when explicit serverUrl is saved, persists atomically, and fails closed across restarts when origin is missing', async () => {
    // 1. Legacy file with explicit saved serverUrl and no credentialOrigin: migrates and persists atomically
    const savedDir = makeDir('osmat-dovet-legacy-saved-');
    const savedConfigPath = join(savedDir, 'dovet-plugin.json');
    writeFileSync(
      savedConfigPath,
      JSON.stringify({
        enabled: true,
        serverUrl: 'https://relay-legacy.example.com/base',
        authCode: 'legacy-saved-token',
      }),
      'utf8',
    );
    const savedStore = new DovetPluginStore({ dataDir: savedDir, localConfigPaths: [], env: {} });
    expect(savedStore.resolveEffectiveConnection().authCode).toBe('legacy-saved-token');
    expect(savedStore.getRawConfig()).not.toHaveProperty('credentialOrigin');

    const migratedDisk = JSON.parse(readFileSync(savedConfigPath, 'utf8')) as Record<string, unknown>;
    expect(migratedDisk.credentialOrigin).toBe('https://relay-legacy.example.com');

    // Restarting from the migrated file keeps same-origin authCode
    const restartedSavedStore = new DovetPluginStore({ dataDir: savedDir, localConfigPaths: [], env: {} });
    expect(restartedSavedStore.resolveEffectiveConnection().authCode).toBe('legacy-saved-token');

    // 2. Legacy file with empty serverUrl relying on discovered local config or env: fails closed even across restarts
    const localDir = makeDir('osmat-dovet-legacy-local-');
    const wsDir = makeDir('osmat-dovet-legacy-ws-');
    const localCfgPath = join(localDir, 'config.json');
    const legacyLocalPath = join(localDir, 'dovet-plugin.json');
    writeFileSync(localCfgPath, JSON.stringify({ server_url: 'https://relay-a.example.com' }), 'utf8');
    writeFileSync(
      legacyLocalPath,
      JSON.stringify({
        enabled: true,
        serverUrl: '',
        authCode: 'legacy-discovered-token',
        autoDiscoverLocalConfig: true,
      }),
      'utf8',
    );

    const discoveredStore = new DovetPluginStore({ dataDir: localDir, localConfigPaths: [localCfgPath], env: {} });
    expect(discoveredStore.resolveEffectiveConnection().serverUrl).toBe('https://relay-a.example.com');
    expect(discoveredStore.resolveEffectiveConnection().authCode).toBe('');

    // Switching local config to origin B in-process AND restarting from the same legacy file must stay fail-closed
    writeFileSync(localCfgPath, JSON.stringify({ server_url: 'https://relay-b.example.com' }), 'utf8');
    expect(discoveredStore.resolveEffectiveConnection().serverUrl).toBe('https://relay-b.example.com');
    expect(discoveredStore.resolveEffectiveConnection().authCode).toBe('');

    const restartedLocalStore = new DovetPluginStore({ dataDir: localDir, localConfigPaths: [localCfgPath], env: {} });
    expect(restartedLocalStore.resolveEffectiveConnection().serverUrl).toBe('https://relay-b.example.com');
    expect(restartedLocalStore.resolveEffectiveConnection().authCode).toBe('');

    // End-to-end restarted server with legacy empty-serverUrl file must send zero Authorization headers to relay B
    const seenAuths: Array<{ url: string; auth: string | null }> = [];
    const srv = createOsmatServer({
      port: 0,
      dataDir: localDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
      dovetLocalConfigPaths: [localCfgPath],
      fetchImpl: (async (input, init) => {
        const hdrs = (init?.headers ?? {}) as Record<string, string>;
        seenAuths.push({ url: String(input), auth: hdrs.Authorization ?? null });
        return new Response(JSON.stringify({ code: 200, result: { rooms: [{ room: 'osmat', count: 0 }] } }), { status: 200 });
      }) as typeof fetch,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');
    const roomsRes = await fetch(`${url}/v1/plugins/dovet/rooms`);
    expect(roomsRes.status).toBe(200);
    expect(seenAuths).toEqual([{ url: 'https://relay-b.example.com/rooms', auth: null }]);

    // Re-submitting authCode explicitly binds and persists credentialOrigin to origin B across restarts
    restartedLocalStore.updateConfig({ authCode: 'rebound-token-b' });
    const persistedB = JSON.parse(readFileSync(legacyLocalPath, 'utf8')) as Record<string, unknown>;
    expect(persistedB.credentialOrigin).toBe('https://relay-b.example.com');
    const afterRebindRestart = new DovetPluginStore({ dataDir: localDir, localConfigPaths: [localCfgPath], env: {} });
    expect(afterRebindRestart.resolveEffectiveConnection().authCode).toBe('rebound-token-b');

    // Switching to origin C after rebind still withholds the B-bound token even after restart
    writeFileSync(localCfgPath, JSON.stringify({ server_url: 'https://relay-c.example.com' }), 'utf8');
    const afterSwitchCRestart = new DovetPluginStore({ dataDir: localDir, localConfigPaths: [localCfgPath], env: {} });
    expect(afterSwitchCRestart.resolveEffectiveConnection().serverUrl).toBe('https://relay-c.example.com');
    expect(afterSwitchCRestart.resolveEffectiveConnection().authCode).toBe('');

    // 3. Legacy file with empty serverUrl + OSMAT_DOVET_URL also fails closed across restarts
    const envDir = makeDir('osmat-dovet-legacy-env-');
    writeFileSync(
      join(envDir, 'dovet-plugin.json'),
      JSON.stringify({ enabled: true, serverUrl: '', authCode: 'legacy-env-token' }),
      'utf8',
    );
    const envStoreA = new DovetPluginStore({
      dataDir: envDir,
      localConfigPaths: [],
      env: { OSMAT_DOVET_URL: 'https://relay-env-a.example.com' },
    });
    expect(envStoreA.resolveEffectiveConnection().authCode).toBe('');
    const envStoreB = new DovetPluginStore({
      dataDir: envDir,
      localConfigPaths: [],
      env: { OSMAT_DOVET_URL: 'https://relay-env-b.example.com' },
    });
    expect(envStoreB.resolveEffectiveConnection().authCode).toBe('');

    // 4. Explicit credentialOrigin is normalized on load
    const normDir = makeDir('osmat-dovet-norm-origin-');
    writeFileSync(
      join(normDir, 'dovet-plugin.json'),
      JSON.stringify({
        enabled: true,
        serverUrl: 'https://relay-norm.example.com',
        authCode: 'norm-token',
        credentialOrigin: 'HTTPS://RELAY-NORM.EXAMPLE.COM:443/extra',
      }),
      'utf8',
    );
    const normStore = new DovetPluginStore({ dataDir: normDir, localConfigPaths: [], env: {} });
    expect(normStore.resolveEffectiveConnection().authCode).toBe('norm-token');
  });

  it('keeps in-memory state, disk file, and onConfigChanged unchanged when PATCH /v1/plugins/dovet/config fails validation', async () => {
    const dataDir = makeDir('osmat-dovet-atomic-data-');
    const wsDir = makeDir('osmat-dovet-atomic-ws-');
    const store = new DovetPluginStore({ dataDir, localConfigPaths: [], env: {} });
    store.updateConfig({
      enabled: false,
      serverUrl: 'https://relay-safe.example.com',
      authCode: 'safe-token',
      enableAgentTools: true,
      autoDiscoverLocalConfig: true,
    });

    const configPath = join(dataDir, 'dovet-plugin.json');
    const diskBefore = readFileSync(configPath, 'utf8');
    const rawBefore = store.getRawConfig();
    const publicBefore = store.getPublicConfig();
    let onConfigChangedCalls = 0;

    const httpServer = createServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      void handleDovetPluginRoute(req, res, reqUrl, {
        dovetPluginStore: store,
        workspaceRoot: wsDir,
        dataDir,
        onConfigChanged: () => {
          onConfigChangedCalls += 1;
        },
      });
    });
    rawServers.push(httpServer);
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = httpServer.address();
    const baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

    const badPatch = await fetch(`${baseUrl}/v1/plugins/dovet/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        enabled: true,
        enableAgentTools: false,
        autoDiscoverLocalConfig: false,
        serverUrl: 'http://public-relay.example.com',
      }),
    });
    expect(badPatch.status).toBe(400);
    const badJson = (await badPatch.json()) as { code?: string };
    expect(badJson.code).toBe('DOVET_HTTPS_REQUIRED');

    expect(onConfigChangedCalls).toBe(0);
    expect(store.getRawConfig()).toEqual(rawBefore);
    expect(store.getPublicConfig()).toEqual(publicBefore);
    expect(readFileSync(configPath, 'utf8')).toBe(diskBefore);
  });

  it('tolerates invalid OSMAT_DOVET_URL on GET and PATCH /v1/plugins/dovet/config when a valid saved serverUrl exists', async () => {
    const dataDir = makeDir('osmat-dovet-bad-env-data-');
    const wsDir = makeDir('osmat-dovet-bad-env-ws-');
    writeFileSync(
      join(dataDir, 'dovet-plugin.json'),
      JSON.stringify({
        enabled: false,
        serverUrl: 'https://relay-saved.example.com',
        authCode: 'saved-token',
      }),
      'utf8',
    );

    const store = new DovetPluginStore({
      dataDir,
      localConfigPaths: [],
      env: { OSMAT_DOVET_URL: 'http://public-relay.example.com' },
    });

    const httpServer = createServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      void handleDovetPluginRoute(req, res, reqUrl, {
        dovetPluginStore: store,
        workspaceRoot: wsDir,
        dataDir,
      });
    });
    rawServers.push(httpServer);
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = httpServer.address();
    const baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

    const getRes = await fetch(`${baseUrl}/v1/plugins/dovet/config`);
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as { config: Record<string, unknown> };
    expect(getJson.config.effectiveServerUrl).toBe('https://relay-saved.example.com');
    expect(getJson.config.hasAuthCode).toBe(true);

    const patchRes = await fetch(`${baseUrl}/v1/plugins/dovet/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: true, senderName: 'ResilientHost' }),
    });
    expect(patchRes.status).toBe(200);
    const patchJson = (await patchRes.json()) as { config: Record<string, unknown> };
    expect(patchJson.config.enabled).toBe(true);
    expect(patchJson.config.senderName).toBe('ResilientHost');
    expect(patchJson.config.effectiveServerUrl).toBe('https://relay-saved.example.com');
  });

  it('ignores masked authCodePreview placeholders on same-origin edits, origin switches, and effective env/local secrets', () => {
    const dataDir = makeDir('osmat-dovet-mask-store-');
    const store = new DovetPluginStore({ dataDir, localConfigPaths: [], env: {} });
    const initial = store.updateConfig({
      enabled: true,
      serverUrl: 'https://relay-a.example.com',
      authCode: 'real-secret-9999',
    });
    expect(initial.authCodePreview).toBe('real••••9999');

    // Same-origin edit echoing authCodePreview must preserve the stored secret
    const sameOrigin = store.updateConfig({
      enabled: true,
      senderName: 'RenamedHost',
      authCode: initial.authCodePreview,
    });
    expect(sameOrigin.senderName).toBe('RenamedHost');
    expect(store.getRawConfig().authCode).toBe('real-secret-9999');
    expect(store.resolveEffectiveConnection().authCode).toBe('real-secret-9999');

    // Origin change echoing authCodePreview must NOT bypass clearStaleAuth
    const switched = store.updateConfig({
      serverUrl: 'https://relay-b.example.com',
      authCode: initial.authCodePreview,
    });
    expect(switched.effectiveServerUrl).toBe('https://relay-b.example.com');
    expect(switched.hasAuthCode).toBe(false);
    expect(store.getRawConfig().authCode).toBe('');
    const persisted = JSON.parse(readFileSync(join(dataDir, 'dovet-plugin.json'), 'utf8')) as Record<string, unknown>;
    expect(persisted.authCode).toBe('');
    expect(persisted.credentialOrigin).toBe('');

    // Effective secret from env: echoing its masked preview must not overwrite empty stored authCode
    const envDir = makeDir('osmat-dovet-mask-env-');
    const envStore = new DovetPluginStore({
      dataDir: envDir,
      localConfigPaths: [],
      env: { OSMAT_DOVET_URL: 'https://relay-env.example.com', OSMAT_DOVET_AUTH_CODE: 'env-secret-8888' },
    });
    const envPublic = envStore.getPublicConfig();
    expect(envPublic.authCodePreview).toBe('env-••••8888');
    envStore.updateConfig({ enabled: true, authCode: envPublic.authCodePreview });
    expect(envStore.getRawConfig().authCode).toBe('');
    expect(envStore.resolveEffectiveConnection().authCode).toBe('env-secret-8888');
  });
});

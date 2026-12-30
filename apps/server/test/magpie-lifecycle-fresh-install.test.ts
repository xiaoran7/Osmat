/**
 * Isolated regression tests for fresh Magpie plugin install isolation.
 * Verifies that `POST /v1/plugins/magpie/lifecycle/install` from `not_installed`
 * starts with clean defaults instead of silently absorbing an unmigrated legacy
 * `<dataDir>/magpie-plugin.json`, while keeping idempotent installs and explicit
 * `migrate` behavior intact.
 * Author: Tanner
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { MagpiePluginLifecycleHost } from '../src/magpie-plugin-lifecycle.js';
import { ProductStore } from '../src/product-store.js';
import * as storeIo from '../src/product-store-io.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

function seedLegacyMagpieConfig(dataDir: string): void {
  writeFileSync(
    join(dataDir, 'magpie-plugin.json'),
    JSON.stringify({
      enabled: true,
      reusePrimaryEndpoint: false,
      baseUrl: 'https://legacy-magpie.example.com',
      apiKey: 'mp-legacy-secret-9999',
      cfClientId: 'cf-legacy-id',
      cfClientSecret: 'cf-legacy-secret',
      pinnedAccount: 'acct-legacy',
      enabledMcpServers: ['docs'],
    }),
    'utf8',
  );
}

describe('@osmat/server Magpie fresh-install default isolation', () => {
  const servers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.shutdown();
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  function makeDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('leaves the legacy config available for migration when saving fresh defaults fails', () => {
    const dataDir = makeDir('osmat-mp-write-failure-');
    const productStore = new ProductStore({ dataDir });
    const lifecycle = new MagpiePluginLifecycleHost({ dataDir, productStore });
    seedLegacyMagpieConfig(dataDir);
    const file = join(dataDir, 'magpie-plugin.json');
    const original = readFileSync(file);
    const write = vi.spyOn(storeIo, 'writeAtomicUtf8Sync').mockImplementationOnce(() => {
      throw new Error('cannot persist defaults');
    });
    try {
      expect(() => lifecycle.install()).toThrow('cannot persist defaults');
      expect(lifecycle.isInstalled()).toBe(false);
      expect(readFileSync(file)).toEqual(original);
      expect(lifecycle.migrateLegacy().lifecycle.migratedFromLegacy).toBe(true);
      expect(lifecycle.getStoreIfInstalled()?.getRawConfig().baseUrl).toBe('https://legacy-magpie.example.com');
    } finally {
      write.mockRestore();
      productStore.close();
    }
  });

  it('fresh install({}) ignores seeded legacy magpie-plugin.json, defaults to installed_disabled, makes 0 outbound calls, and stays clean across restart', async () => {
    const dataDir = makeDir('osmat-mp-fresh1-data-');
    const wsDir = makeDir('osmat-mp-fresh1-ws-');
    seedLegacyMagpieConfig(dataDir);

    const outboundRequests: string[] = [];
    const stubFetch: typeof fetch = (async (input) => {
      outboundRequests.push(String(input));
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: JSON_HEADERS });
    }) as typeof fetch;

    const srv1 = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      autoStartRunner: false,
      skipAdbProbe: true,
      fetchImpl: stubFetch,
    });
    servers.push(srv1);
    const { url: url1 } = await srv1.start(0, '127.0.0.1');

    const preStatus = (await (await fetch(`${url1}/v1/plugins/magpie/lifecycle`)).json()) as {
      lifecycle: { state: string; hasLegacyConfig: boolean; migratedFromLegacy: boolean };
    };
    expect(preStatus.lifecycle).toMatchObject({
      state: 'not_installed',
      hasLegacyConfig: true,
      migratedFromLegacy: false,
    });

    const installRes = await fetch(`${url1}/v1/plugins/magpie/lifecycle/install`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: '{}',
    });
    expect(installRes.status).toBe(200);
    const installText = await installRes.text();
    expect(installText).not.toContain('mp-legacy-secret-9999');
    expect(installText).not.toContain('cf-legacy-secret');
    expect(installText).not.toContain('legacy-magpie.example.com');

    const installJson = JSON.parse(installText) as {
      ok: boolean;
      lifecycle: { state: string; installed: boolean; enabled: boolean; migratedFromLegacy: boolean };
      config: {
        enabled: boolean;
        reusePrimaryEndpoint: boolean;
        baseUrl: string;
        effectiveBaseUrl: string;
        hasApiKey: boolean;
        cfClientId: string;
        hasCfSecret: boolean;
        pinnedAccount: string;
        enabledMcpServers: string[];
      };
    };
    expect(installJson.lifecycle).toMatchObject({
      state: 'installed_disabled',
      installed: true,
      enabled: false,
      migratedFromLegacy: false,
    });
    expect(installJson.config).toMatchObject({
      enabled: false,
      reusePrimaryEndpoint: true,
      baseUrl: '',
      effectiveBaseUrl: '',
      hasApiKey: false,
      cfClientId: '',
      hasCfSecret: false,
      pinnedAccount: '',
      enabledMcpServers: [],
    });

    // Disabled proxy endpoint returns 403 and makes 0 outbound requests
    const modelsRes = await fetch(`${url1}/v1/plugins/magpie/models`);
    expect(modelsRes.status).toBe(403);
    expect(outboundRequests).toEqual([]);

    // Persisted config on disk must not contain legacy secrets or URL
    const persistedRaw = readFileSync(join(dataDir, 'magpie-plugin.json'), 'utf8');
    expect(persistedRaw).not.toContain('mp-legacy-secret-9999');
    expect(persistedRaw).not.toContain('cf-legacy-secret');
    expect(persistedRaw).not.toContain('legacy-magpie.example.com');

    // Restart server against the same dataDir and verify clean state persists
    await servers.pop()!.shutdown();

    const srv2 = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      autoStartRunner: false,
      skipAdbProbe: true,
      fetchImpl: stubFetch,
    });
    servers.push(srv2);
    const { url: url2 } = await srv2.start(0, '127.0.0.1');

    const statusAfterRestart = (await (await fetch(`${url2}/v1/plugins/magpie/lifecycle`)).json()) as {
      lifecycle: { state: string; installed: boolean; enabled: boolean; migratedFromLegacy: boolean };
    };
    expect(statusAfterRestart.lifecycle).toMatchObject({
      state: 'installed_disabled',
      installed: true,
      enabled: false,
      migratedFromLegacy: false,
    });

    const configAfterRestart = (await (await fetch(`${url2}/v1/plugins/magpie/config`)).json()) as {
      config: {
        enabled: boolean;
        reusePrimaryEndpoint: boolean;
        baseUrl: string;
        hasApiKey: boolean;
        cfClientId: string;
        hasCfSecret: boolean;
        pinnedAccount: string;
        enabledMcpServers: string[];
      };
    };
    expect(configAfterRestart.config).toMatchObject({
      enabled: false,
      reusePrimaryEndpoint: true,
      baseUrl: '',
      hasApiKey: false,
      cfClientId: '',
      hasCfSecret: false,
      pinnedAccount: '',
      enabledMcpServers: [],
    });
    expect(outboundRequests).toEqual([]);
  });

  it('fresh install({ enabled: true }) starts enabled with clean defaults and zero legacy secrets', async () => {
    const dataDir = makeDir('osmat-mp-fresh2-data-');
    const wsDir = makeDir('osmat-mp-fresh2-ws-');
    seedLegacyMagpieConfig(dataDir);

    const outboundRequests: string[] = [];
    const stubFetch: typeof fetch = (async (input) => {
      outboundRequests.push(String(input));
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: JSON_HEADERS });
    }) as typeof fetch;

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      autoStartRunner: false,
      skipAdbProbe: true,
      fetchImpl: stubFetch,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const installRes = await fetch(`${url}/v1/plugins/magpie/lifecycle/install`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: true }),
    });
    expect(installRes.status).toBe(200);
    const installJson = (await installRes.json()) as {
      lifecycle: { state: string; installed: boolean; enabled: boolean; migratedFromLegacy: boolean };
      config: {
        enabled: boolean;
        reusePrimaryEndpoint: boolean;
        baseUrl: string;
        hasApiKey: boolean;
        cfClientId: string;
        hasCfSecret: boolean;
        pinnedAccount: string;
        enabledMcpServers: string[];
      };
    };
    expect(installJson.lifecycle).toMatchObject({
      state: 'installed_enabled',
      installed: true,
      enabled: true,
      migratedFromLegacy: false,
    });
    expect(installJson.config).toMatchObject({
      enabled: true,
      reusePrimaryEndpoint: true,
      baseUrl: '',
      hasApiKey: false,
      cfClientId: '',
      hasCfSecret: false,
      pinnedAccount: '',
      enabledMcpServers: [],
    });
    expect(outboundRequests).toEqual([]);
  });

  it('idempotent install({}) after installation preserves active config and credentials', async () => {
    const dataDir = makeDir('osmat-mp-fresh3-data-');
    const wsDir = makeDir('osmat-mp-fresh3-ws-');

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      autoStartRunner: false,
      skipAdbProbe: true,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    expect(
      (
        await fetch(`${url}/v1/plugins/magpie/lifecycle/install`, {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify({ enabled: true }),
        })
      ).status,
    ).toBe(200);

    const patchRes = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        enabled: true,
        reusePrimaryEndpoint: false,
        baseUrl: 'https://active-magpie.example.com',
        apiKey: 'mp-active-secret-1234',
        cfClientId: 'cf-active-id',
        cfClientSecret: 'cf-active-secret',
        pinnedAccount: 'acct-active',
        enabledMcpServers: ['docs'],
      }),
    });
    expect(patchRes.status).toBe(200);

    // Calling install({}) again while already installed must be non-destructive
    const secondInstallRes = await fetch(`${url}/v1/plugins/magpie/lifecycle/install`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: '{}',
    });
    expect(secondInstallRes.status).toBe(200);
    const secondJson = (await secondInstallRes.json()) as {
      lifecycle: { state: string; installed: boolean; enabled: boolean };
      config: {
        enabled: boolean;
        reusePrimaryEndpoint: boolean;
        baseUrl: string;
        hasApiKey: boolean;
        cfClientId: string;
        hasCfSecret: boolean;
        pinnedAccount: string;
        enabledMcpServers: string[];
      };
    };
    expect(secondJson.lifecycle).toMatchObject({
      state: 'installed_enabled',
      installed: true,
      enabled: true,
    });
    expect(secondJson.config).toMatchObject({
      enabled: true,
      reusePrimaryEndpoint: false,
      baseUrl: 'https://active-magpie.example.com',
      hasApiKey: true,
      cfClientId: 'cf-active-id',
      hasCfSecret: true,
      pinnedAccount: 'acct-active',
      enabledMcpServers: ['docs'],
    });
  });

  it('explicit migrate still preserves origin-bound legacy credentials and sets migratedFromLegacy=true', async () => {
    const dataDir = makeDir('osmat-mp-fresh4-data-');
    const wsDir = makeDir('osmat-mp-fresh4-ws-');
    seedLegacyMagpieConfig(dataDir);

    const seenHeaders: Array<{ url: string; auth: string | null; cfId: string | null; cfSec: string | null }> = [];
    const stubFetch: typeof fetch = (async (input, init) => {
      const hdrs = new Headers(init?.headers);
      seenHeaders.push({
        url: String(input),
        auth: hdrs.get('Authorization'),
        cfId: hdrs.get('CF-Access-Client-Id'),
        cfSec: hdrs.get('CF-Access-Client-Secret'),
      });
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'anthropic/claude-opus-4-6' }] }), {
          status: 200,
          headers: JSON_HEADERS,
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: JSON_HEADERS });
    }) as typeof fetch;

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      autoStartRunner: false,
      skipAdbProbe: true,
      fetchImpl: stubFetch,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const migrateRes = await fetch(`${url}/v1/plugins/magpie/lifecycle/migrate`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: '{}',
    });
    expect(migrateRes.status).toBe(200);
    const migrateJson = (await migrateRes.json()) as {
      lifecycle: { state: string; installed: boolean; enabled: boolean; migratedFromLegacy: boolean };
      config: {
        enabled: boolean;
        reusePrimaryEndpoint: boolean;
        baseUrl: string;
        hasApiKey: boolean;
        cfClientId: string;
        hasCfSecret: boolean;
        pinnedAccount: string;
        enabledMcpServers: string[];
      };
    };
    expect(migrateJson.lifecycle).toMatchObject({
      state: 'installed_enabled',
      installed: true,
      enabled: true,
      migratedFromLegacy: true,
    });
    expect(migrateJson.config).toMatchObject({
      enabled: true,
      reusePrimaryEndpoint: false,
      baseUrl: 'https://legacy-magpie.example.com',
      hasApiKey: true,
      cfClientId: 'cf-legacy-id',
      hasCfSecret: true,
      pinnedAccount: 'acct-legacy',
      enabledMcpServers: ['docs'],
    });

    const modelsRes = await fetch(`${url}/v1/plugins/magpie/models`);
    expect(modelsRes.status).toBe(200);
    expect(seenHeaders.at(-1)).toEqual({
      url: 'https://legacy-magpie.example.com/v1/models',
      auth: 'Bearer mp-legacy-secret-9999',
      cfId: 'cf-legacy-id',
      cfSec: 'cf-legacy-secret',
    });
  });
});

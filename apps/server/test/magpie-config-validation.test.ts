/**
 * Focused regression tests for Node Magpie plugin config validation and credential safety.
 * Verifies effective endpoint validation when `patch.baseUrl` is omitted, rejection of
 * CF Access headers on `http://`, `:3430` control port, embedded URL credentials, and
 * zero idle upstream requests when disabled or unconfigured.
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

describe('@osmat/server Magpie config validation and credential safety', () => {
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

  it('rejects adding Cloudflare Access headers without baseUrl onto an existing http:// endpoint and keeps prior config intact', async () => {
    const dataDir = makeDir('osmat-mp-val-data-');
    const wsDir = makeDir('osmat-mp-val-ws-');
    const fetchedUrls: string[] = [];

    const mockFetch: typeof fetch = (async (input) => {
      const u = String(input);
      fetchedUrls.push(u);
      if (u.endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'openai/gpt-5', owned_by: 'openai' }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
      autoStartRunner: false,
      fetchImpl: mockFetch,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // Disabled / unconfigured Magpie must make 0 upstream requests
    expect(fetchedUrls.length).toBe(0);

    // 1. Save valid local http:// Magpie endpoint without CF Access headers
    const initRes = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        enabled: true,
        reusePrimaryEndpoint: false,
        baseUrl: 'http://127.0.0.1:3425',
        apiKey: 'mp-local-key-1234',
      }),
    });
    expect(initRes.status).toBe(200);

    // 2. Patch CF Access headers WITHOUT resending baseUrl -> must fail with 400 MAGPIE_CF_REQUIRES_HTTPS
    const cfPatchRes = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        cfClientId: 'cf-access-id.access',
        cfClientSecret: 'cf-access-secret-value',
      }),
    });
    expect(cfPatchRes.status).toBe(400);
    const cfPatchJson = (await cfPatchRes.json()) as { ok: boolean; error?: string; code?: string };
    expect(cfPatchJson.ok).toBe(false);
    expect(cfPatchJson.error ?? cfPatchJson.code).toBe('MAGPIE_CF_REQUIRES_HTTPS');

    // 3. Prior valid config remains intact and subsequent /models succeeds
    const cfgRes = await fetch(`${url}/v1/plugins/magpie/config`);
    expect(cfgRes.status).toBe(200);
    const cfgJson = (await cfgRes.json()) as {
      config: { baseUrl: string; cfClientId: string; hasCfSecret: boolean; hasApiKey: boolean };
    };
    expect(cfgJson.config.baseUrl).toBe('http://127.0.0.1:3425');
    expect(cfgJson.config.cfClientId).toBe('');
    expect(cfgJson.config.hasCfSecret).toBe(false);
    expect(cfgJson.config.hasApiKey).toBe(true);

    const modelsRes = await fetch(`${url}/v1/plugins/magpie/models`);
    expect(modelsRes.status).toBe(200);
  });

  it('validates effective primary endpoint when reusePrimaryEndpoint=true and rejects CF-on-HTTP, :3430, and embedded credentials', async () => {
    const dataDir = makeDir('osmat-mp-val2-data-');
    const wsDir = makeDir('osmat-mp-val2-ws-');
    let upstreamCalls = 0;

    const mockFetch: typeof fetch = (async () => {
      upstreamCalls += 1;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
      autoStartRunner: false,
      fetchImpl: mockFetch,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // Set primary gateway to local http://127.0.0.1:3425
    srv.productStore.updateSettings({ upstreamBaseUrl: 'http://127.0.0.1:3425', upstreamApiKey: 'sk-primary' });

    // Adding CF headers while reusing http:// primary must be rejected with 400 MAGPIE_CF_REQUIRES_HTTPS
    const reuseCfRes = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        enabled: true,
        reusePrimaryEndpoint: true,
        cfClientId: 'cf-primary-id',
        cfClientSecret: 'cf-primary-secret',
      }),
    });
    expect(reuseCfRes.status).toBe(400);
    const reuseCfJson = (await reuseCfRes.json()) as { error?: string; code?: string };
    expect(reuseCfJson.error ?? reuseCfJson.code).toBe('MAGPIE_CF_REQUIRES_HTTPS');

    // Control port :3430 rejected
    const ctrlRes = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        reusePrimaryEndpoint: false,
        baseUrl: 'http://127.0.0.1:3430',
      }),
    });
    expect(ctrlRes.status).toBe(400);
    const ctrlJson = (await ctrlRes.json()) as { error?: string; code?: string };
    expect(ctrlJson.error ?? ctrlJson.code).toBe('MAGPIE_CONTROL_PORT_FORBIDDEN');

    // Embedded credentials rejected
    const credsRes = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        reusePrimaryEndpoint: false,
        baseUrl: 'https://alice:secretpass@magpie.example.com',
      }),
    });
    expect(credsRes.status).toBe(400);
    const credsJson = (await credsRes.json()) as { error?: string; code?: string };
    expect(credsJson.error ?? credsJson.code).toBe('MAGPIE_CREDENTIALS_IN_URL');

    // Save valid standalone config, then switch reusePrimaryEndpoint=false -> true when primary is :3430 -> rejected
    const standaloneOk = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ reusePrimaryEndpoint: false, baseUrl: 'http://127.0.0.1:3425' }),
    });
    expect(standaloneOk.status).toBe(200);
    srv.productStore.updateSettings({ upstreamBaseUrl: 'http://127.0.0.1:3430' });
    const badPrimarySwitch = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ reusePrimaryEndpoint: true }),
    });
    expect(badPrimarySwitch.status).toBe(400);
    const badPrimaryJson = (await badPrimarySwitch.json()) as { error?: string; code?: string };
    expect(badPrimaryJson.error ?? badPrimaryJson.code).toBe('MAGPIE_CONTROL_PORT_FORBIDDEN');

    // Valid HTTPS endpoint + subsequent CF patch without baseUrl succeeds
    const httpsRes = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        enabled: true,
        reusePrimaryEndpoint: false,
        baseUrl: 'https://magpie-secure.example.com/v1',
      }),
    });
    expect(httpsRes.status).toBe(200);

    const httpsCfRes = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        cfClientId: 'cf-https-id',
        cfClientSecret: 'cf-https-secret',
      }),
    });
    expect(httpsCfRes.status).toBe(200);
    const httpsCfJson = (await httpsCfRes.json()) as {
      config: { baseUrl: string; cfClientId: string; hasCfSecret: boolean };
    };
    expect(httpsCfJson.config.baseUrl).toBe('https://magpie-secure.example.com');
    expect(httpsCfJson.config.cfClientId).toBe('cf-https-id');
    expect(httpsCfJson.config.hasCfSecret).toBe(true);
    expect(upstreamCalls).toBe(0);
  });

  it('rejects switching to reusePrimaryEndpoint or enabling when primary URL embeds userinfo without echoing URL, while allowing disabling', async () => {
    const dataDir = makeDir('osmat-mp-userinfo-data-');
    const wsDir = makeDir('osmat-mp-userinfo-ws-');
    let upstreamCalls = 0;

    const mockFetch: typeof fetch = (async () => {
      upstreamCalls += 1;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
      autoStartRunner: false,
      fetchImpl: mockFetch,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // 1. Seed valid standalone config, then simulate a primary URL with embedded userinfo (e.g. env/legacy)
    const standaloneRes = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        enabled: true,
        reusePrimaryEndpoint: false,
        baseUrl: 'http://127.0.0.1:3425',
      }),
    });
    expect(standaloneRes.status).toBe(200);

    const origGetSettings = srv.productStore.getSettings.bind(srv.productStore);
    let forcedPrimaryUrl: string | null = 'https://demo:placeholder@relay.example/v1';
    vi.spyOn(srv.productStore, 'getSettings').mockImplementation(() => {
      const base = origGetSettings();
      return forcedPrimaryUrl === null
        ? base
        : { ...base, upstreamBaseUrl: forcedPrimaryUrl, upstreamApiKey: 'sk-primary-userinfo' };
    });

    // Switching standalone -> reusePrimaryEndpoint=true must be rejected with sanitized 400
    const switchRes = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ reusePrimaryEndpoint: true }),
    });
    expect(switchRes.status).toBe(400);
    const switchText = await switchRes.text();
    expect(switchText).not.toContain('demo');
    expect(switchText).not.toContain('placeholder');
    expect(switchText).not.toContain('relay.example');
    const switchJson = JSON.parse(switchText) as { ok: boolean; error?: string; code?: string };
    expect(switchJson.ok).toBe(false);
    expect(switchJson.code ?? switchJson.error).toBe('MAGPIE_CREDENTIALS_IN_URL');

    // Prior standalone config remains intact
    const afterSwitchCfg = (await (await fetch(`${url}/v1/plugins/magpie/config`)).json()) as {
      config: { enabled: boolean; reusePrimaryEndpoint: boolean; baseUrl: string };
    };
    expect(afterSwitchCfg.config.enabled).toBe(true);
    expect(afterSwitchCfg.config.reusePrimaryEndpoint).toBe(false);
    expect(afterSwitchCfg.config.baseUrl).toBe('http://127.0.0.1:3425');

    // 2. When already reusing primary (disabled), enabling must be rejected with sanitized 400
    forcedPrimaryUrl = '';
    const resetReuseRes = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: false, reusePrimaryEndpoint: true, baseUrl: '' }),
    });
    expect(resetReuseRes.status).toBe(200);

    forcedPrimaryUrl = 'https://demo:placeholder@relay.example/v1';
    const enableRes = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: true }),
    });
    expect(enableRes.status).toBe(400);
    const enableText = await enableRes.text();
    expect(enableText).not.toContain('demo');
    expect(enableText).not.toContain('placeholder');
    expect(enableText).not.toContain('relay.example');
    const enableJson = JSON.parse(enableText) as { ok: boolean; error?: string; code?: string };
    expect(enableJson.ok).toBe(false);
    expect(enableJson.code ?? enableJson.error).toBe('MAGPIE_CREDENTIALS_IN_URL');

    const afterEnableCfg = (await (await fetch(`${url}/v1/plugins/magpie/config`)).json()) as {
      config: { enabled: boolean; reusePrimaryEndpoint: boolean };
    };
    expect(afterEnableCfg.config.enabled).toBe(false);
    expect(afterEnableCfg.config.reusePrimaryEndpoint).toBe(true);

    // 3. Disabling while reusing a userinfo primary URL must still succeed
    const disableRes = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: false }),
    });
    expect(disableRes.status).toBe(200);

    // Also allow disabling when previously enabled on a valid primary URL that was later mutated to embed userinfo
    forcedPrimaryUrl = 'https://valid-relay.example/v1';
    expect(
      (
        await fetch(`${url}/v1/plugins/magpie/config`, {
          method: 'PATCH',
          headers: JSON_HEADERS,
          body: JSON.stringify({ enabled: true }),
        })
      ).status,
    ).toBe(200);
    forcedPrimaryUrl = 'https://demo:placeholder@relay.example/v1';
    const disableFromEnabledRes = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: false }),
    });
    expect(disableFromEnabledRes.status).toBe(200);
    const afterDisableCfg = (await (await fetch(`${url}/v1/plugins/magpie/config`)).json()) as {
      config: { enabled: boolean };
    };
    expect(afterDisableCfg.config.enabled).toBe(false);
    expect(upstreamCalls).toBe(0);
  });
});

/**
 * Reusable Magpie plugin-adapter lifecycle parity contract suite (`magpie-plugin-adapter-parity.test.ts`).
 * - Runs against any `MagpiePluginAdapter` factory to guarantee zero-regression cutover from the
 *   built-in Magpie adapter to the future official `xiaoran7/agenthub-plugins` P2 Magpie adapter.
 * - Covers all 4 lifecycle states: uninstalled, migrate from existing `magpie-plugin.json`,
 *   disable mid-session, and reinstall.
 * - Verifies security and read-only invariants: zero calls to `:3430`, same-origin secret isolation
 *   on `/v1/plugins/magpie/probe`, masked-secret preservation, immediate `MAGPIE_PLUGIN_DISABLED`
 *   rejection on disable, and forced dashboard cache eviction.
 * Author: Tanner
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createBuiltinMagpiePluginAdapter,
  createOfficialMagpiePluginAdapter,
  createOsmatServer,
  MAGPIE_CUTOVER_GATE_CHECKLIST,
  MagpiePluginStore,
  ProductStore,
  resolveOfficialMagpieAdapterEntry,
  type MagpiePluginAdapter,
  type MagpiePluginAdapterFactory,
  type OsmatServerHandle,
} from '../src/index.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

export function runMagpiePluginAdapterParitySuite(
  suiteName: string,
  adapterFactory: MagpiePluginAdapterFactory,
): void {
  describe(`MagpiePluginAdapter lifecycle parity contract [${suiteName}]`, () => {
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

    async function startWithAdapter(options: {
      dataDir: string;
      workspaceDir: string;
      fetchImpl: typeof fetch;
      fallbackMagpieUrl?: string;
    }): Promise<{ srv: OsmatServerHandle; url: string; adapter: MagpiePluginAdapter }> {
      let captured: MagpiePluginAdapter | null = null;
      const srv = createOsmatServer({
        port: 0,
        dataDir: options.dataDir,
        workspaceDir: options.workspaceDir,
        magpieUrl: options.fallbackMagpieUrl,
        skipAdbProbe: true,
        autoStartRunner: false,
        fetchImpl: options.fetchImpl,
        magpiePluginAdapter: (ctx) => {
          captured = adapterFactory(ctx);
          return captured;
        },
      });
      servers.push(srv);
      const { url } = await srv.start(0, '127.0.0.1');
      if (!captured) throw new Error('Adapter factory was not invoked by createOsmatServer');
      return { srv, url, adapter: captured };
    }

    it('lifecycle 1 (uninstalled): defaults disabled, blocks proxy routes with MAGPIE_PLUGIN_DISABLED, and emits no headers or MCP runtime', async () => {
      const dataDir = makeDir('osmat-mp-parity-uninstalled-data-');
      const wsDir = makeDir('osmat-mp-parity-uninstalled-ws-');
      const outboundUrls: string[] = [];

      const mockFetch: typeof fetch = (async (input) => {
        outboundUrls.push(String(input));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch;

      const { url, adapter } = await startWithAdapter({ dataDir, workspaceDir: wsDir, fetchImpl: mockFetch });

      const cfgRes = await fetch(`${url}/v1/plugins/magpie/config`);
      expect(cfgRes.status).toBe(200);
      const cfgJson = (await cfgRes.json()) as {
        ok: boolean;
        config: {
          enabled: boolean;
          reusePrimaryEndpoint: boolean;
          hasApiKey: boolean;
          hasCfSecret: boolean;
          enabledMcpServers: string[];
        };
      };
      expect(cfgJson.ok).toBe(true);
      expect(cfgJson.config.enabled).toBe(false);
      expect(cfgJson.config.reusePrimaryEndpoint).toBe(true);
      expect(cfgJson.config.hasApiKey).toBe(false);
      expect(cfgJson.config.hasCfSecret).toBe(false);
      expect(cfgJson.config.enabledMcpServers).toEqual([]);

      expect(adapter.modelHeaders('https://magpie.example.com')).toBeUndefined();
      expect(adapter.createMcpToolRuntime(mockFetch)).toBeNull();

      for (const reqSpec of [
        { method: 'GET', path: '/v1/plugins/magpie/dashboard' },
        { method: 'GET', path: '/v1/plugins/magpie/models' },
        { method: 'GET', path: '/v1/plugins/magpie/mcp' },
        { method: 'POST', path: '/v1/plugins/magpie/mcp/call', body: JSON.stringify({ server: 'docs', tool: 'search' }) },
      ]) {
        const res = await fetch(`${url}${reqSpec.path}`, {
          method: reqSpec.method,
          ...(reqSpec.body ? { headers: JSON_HEADERS, body: reqSpec.body } : {}),
        });
        expect(res.status, `Expected 403 for ${reqSpec.method} ${reqSpec.path}`).toBe(403);
        const body = (await res.json()) as { ok: boolean; code: string; error: string };
        expect(body.ok).toBe(false);
        expect(body.code).toBe('MAGPIE_PLUGIN_DISABLED');
        expect(body.error).toBe('MAGPIE_PLUGIN_DISABLED');
      }

      expect(outboundUrls).toEqual([]);
    });

    it('lifecycle 2 (migrate): loads legacy magpie-plugin.json, preserves masked secrets, isolates cross-origin probe secrets, and blocks :3430', async () => {
      const dataDir = makeDir('osmat-mp-parity-migrate-data-');
      const wsDir = makeDir('osmat-mp-parity-migrate-ws-');

      // Pre-seed legacy magpie-plugin.json (without credentialOrigin)
      writeFileSync(
        join(dataDir, 'magpie-plugin.json'),
        `${JSON.stringify({
          enabled: true,
          reusePrimaryEndpoint: false,
          baseUrl: 'https://migrated-gw.example.com',
          apiKey: 'sk-migrated-secret-4321',
          cfClientId: 'cf-migrated-id',
          cfClientSecret: 'cf-migrated-secret-8765',
          pinnedAccount: 'acct-migrated',
          enabledMcpServers: ['web-search'],
        }, null, 2)}\n`,
        'utf8',
      );

      const seenRequests: Array<{ url: string; auth: string | null; cfId: string | null; cfSec: string | null }> = [];
      const mockFetch: typeof fetch = (async (input, init) => {
        const urlStr = String(input);
        const hdrs = new Headers(init?.headers);
        seenRequests.push({
          url: urlStr,
          auth: hdrs.get('Authorization'),
          cfId: hdrs.get('CF-Access-Client-Id'),
          cfSec: hdrs.get('CF-Access-Client-Secret'),
        });
        if (urlStr.endsWith('/api/hello')) {
          return new Response(JSON.stringify({ service: 'magpie', version: '0.2.1' }), { status: 200 });
        }
        if (urlStr.endsWith('/v1/models')) {
          return new Response(JSON.stringify({ data: [{ id: 'openai/gpt-5.4' }] }), { status: 200 });
        }
        if (urlStr.includes('/mcp/web-search')) {
          const { id } = JSON.parse(String(init?.body));
          return new Response(
            JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'migrated-mcp-ok' }] } }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch;

      const { url, adapter } = await startWithAdapter({ dataDir, workspaceDir: wsDir, fetchImpl: mockFetch });

      // Public config never leaks plaintext secrets
      const cfgRes = await fetch(`${url}/v1/plugins/magpie/config`);
      expect(cfgRes.status).toBe(200);
      const cfgText = await cfgRes.text();
      expect(cfgText).not.toContain('sk-migrated-secret-4321');
      expect(cfgText).not.toContain('cf-migrated-secret-8765');
      const cfgJson = JSON.parse(cfgText) as {
        config: {
          enabled: boolean;
          effectiveBaseUrl: string;
          hasApiKey: boolean;
          apiKeyMasked: string;
          hasCfSecret: boolean;
          pinnedAccount: string;
          enabledMcpServers: string[];
        };
      };
      expect(cfgJson.config.enabled).toBe(true);
      expect(cfgJson.config.effectiveBaseUrl).toBe('https://migrated-gw.example.com');
      expect(cfgJson.config.hasApiKey).toBe(true);
      expect(cfgJson.config.apiKeyMasked).toBe('sk-m••••4321');
      expect(cfgJson.config.hasCfSecret).toBe(true);
      expect(cfgJson.config.pinnedAccount).toBe('acct-migrated');
      expect(cfgJson.config.enabledMcpServers).toEqual(['web-search']);

      // Origin-scoped modelHeaders
      expect(adapter.modelHeaders('https://migrated-gw.example.com/v1')).toEqual({
        'X-Magpie-Account': 'acct-migrated',
        'CF-Access-Client-Id': 'cf-migrated-id',
        'CF-Access-Client-Secret': 'cf-migrated-secret-8765',
      });
      expect(adapter.modelHeaders('https://other-origin.example.com/v1')).toBeUndefined();

      // Masked-secret preservation on PATCH /config
      const patchRes = await fetch(`${url}/v1/plugins/magpie/config`, {
        method: 'PATCH',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          apiKey: cfgJson.config.apiKeyMasked,
          cfClientSecret: 'cf-m••••8765',
          pinnedAccount: 'acct-migrated-v2',
        }),
      });
      expect(patchRes.status).toBe(200);
      const persisted = JSON.parse(readFileSync(join(dataDir, 'magpie-plugin.json'), 'utf8')) as {
        apiKey: string;
        cfClientSecret: string;
      };
      expect(persisted.apiKey).toBe('sk-migrated-secret-4321');
      expect(persisted.cfClientSecret).toBe('cf-migrated-secret-8765');

      // Same-origin probe uses stored credentials; cross-origin probe MUST NOT receive stored secrets
      seenRequests.length = 0;
      const sameOriginProbe = await fetch(`${url}/v1/plugins/magpie/probe`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          reusePrimaryEndpoint: false,
          baseUrl: 'https://migrated-gw.example.com',
          apiKey: cfgJson.config.apiKeyMasked,
          cfClientSecret: 'cf-m••••8765',
        }),
      });
      expect(sameOriginProbe.status).toBe(200);
      expect(seenRequests.length).toBeGreaterThan(0);
      expect(
        seenRequests.every(
          (r) => r.auth === 'Bearer sk-migrated-secret-4321' && r.cfSec === 'cf-migrated-secret-8765',
        ),
      ).toBe(true);

      seenRequests.length = 0;
      const crossOriginProbe = await fetch(`${url}/v1/plugins/magpie/probe`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          reusePrimaryEndpoint: false,
          baseUrl: 'https://evil-probe.example.com',
        }),
      });
      expect(crossOriginProbe.status).toBe(200);
      expect(seenRequests.length).toBeGreaterThan(0);
      expect(seenRequests.every((r) => r.auth === null && r.cfId === null && r.cfSec === null)).toBe(true);

      // Read-only invariant: :3430 control plane is strictly blocked with zero outbound calls
      seenRequests.length = 0;
      const blockedConfig = await fetch(`${url}/v1/plugins/magpie/config`, {
        method: 'PATCH',
        headers: JSON_HEADERS,
        body: JSON.stringify({ reusePrimaryEndpoint: false, baseUrl: 'http://127.0.0.1:3430' }),
      });
      expect(blockedConfig.status).toBe(400);
      const blockedProbe = await fetch(`${url}/v1/plugins/magpie/probe`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ reusePrimaryEndpoint: false, baseUrl: 'http://127.0.0.1:3430' }),
      });
      expect(blockedProbe.status).toBe(400);
      expect(seenRequests.some((r) => r.url.includes(':3430'))).toBe(false);
      expect(seenRequests).toEqual([]);

      // Live magpie_mcp runtime execution
      const runtime = adapter.createMcpToolRuntime(mockFetch);
      expect(runtime).not.toBeNull();
      const mcpOk = await runtime!.execute({
        name: 'magpie_mcp',
        input: { server: 'web-search', action: 'call_tool', tool: 'search', arguments: { q: 'osmat' } },
      });
      expect(mcpOk?.ok).toBe(true);
      expect(mcpOk?.content).toContain('migrated-mcp-ok');

      const mcpDenied = await runtime!.execute({
        name: 'magpie_mcp',
        input: { server: 'forbidden-server', action: 'call_tool', tool: 'search' },
      });
      expect(mcpDenied?.ok).toBe(false);
      expect(mcpDenied?.content).toContain('MAGPIE_MCP_SERVER_NOT_ENABLED');
    });

    it('lifecycle 3 (disable mid-session): immediately rejects active MCP runtime and proxy routes with MAGPIE_PLUGIN_DISABLED and zero outbound fetch', async () => {
      const dataDir = makeDir('osmat-mp-parity-disable-data-');
      const wsDir = makeDir('osmat-mp-parity-disable-ws-');
      const outboundUrls: string[] = [];

      const mockFetch: typeof fetch = (async (input) => {
        outboundUrls.push(String(input));
        if (String(input).endsWith('/api/hello')) {
          return new Response(JSON.stringify({ service: 'magpie', version: '0.2.1' }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch;

      const { url, adapter } = await startWithAdapter({ dataDir, workspaceDir: wsDir, fetchImpl: mockFetch });

      await fetch(`${url}/v1/plugins/magpie/config`, {
        method: 'PATCH',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          enabled: true,
          reusePrimaryEndpoint: false,
          baseUrl: 'https://disable-gw.example.com',
          apiKey: 'sk-disable-1111',
          pinnedAccount: 'acct-disable',
          enabledMcpServers: ['docs'],
        }),
      });

      // Warm dashboard cache and create live MCP runtime while enabled
      const dashRes = await fetch(`${url}/v1/plugins/magpie/dashboard?window=24h`);
      expect(dashRes.status).toBe(200);
      expect(((await dashRes.json()) as { ok: boolean }).ok).toBe(true);
      const runtime = adapter.createMcpToolRuntime(mockFetch);
      expect(runtime).not.toBeNull();

      // Disable mid-session
      outboundUrls.length = 0;
      const disableRes = await fetch(`${url}/v1/plugins/magpie/config`, {
        method: 'PATCH',
        headers: JSON_HEADERS,
        body: JSON.stringify({ enabled: false }),
      });
      expect(disableRes.status).toBe(200);

      // Existing MCP runtime must fail closed immediately with zero outbound fetch
      const toolResult = await runtime!.execute({
        name: 'magpie_mcp',
        input: { server: 'docs', action: 'call_tool', tool: 'read' },
      });
      expect(toolResult?.ok).toBe(false);
      expect(toolResult?.isError).toBe(true);
      expect(toolResult?.content).toContain('MAGPIE_PLUGIN_DISABLED');

      // Proxy routes and modelHeaders immediately reflect disabled state
      expect(adapter.modelHeaders('https://disable-gw.example.com')).toBeUndefined();
      const dashDisabled = await fetch(`${url}/v1/plugins/magpie/dashboard?window=24h`);
      expect(dashDisabled.status).toBe(403);
      expect(((await dashDisabled.json()) as { code: string }).code).toBe('MAGPIE_PLUGIN_DISABLED');
      const disabledProbe = await fetch(`${url}/v1/plugins/magpie/probe`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ baseUrl: 'https://draft.example.com', reusePrimaryEndpoint: true }),
      });
      expect(disabledProbe.status).toBe(403);
      expect(await disabledProbe.json()).toMatchObject({ code: 'MAGPIE_PLUGIN_DISABLED' });
      expect(outboundUrls).toEqual([]);
    });

    it('lifecycle 4 (reinstall): wipes stale creds on origin change, restores live routes/tools, and forces dashboard cache eviction', async () => {
      const dataDir = makeDir('osmat-mp-parity-reinstall-data-');
      const wsDir = makeDir('osmat-mp-parity-reinstall-ws-');
      let upstreamDown = false;
      const seenRequests: Array<{ url: string; auth: string | null }> = [];

      const mockFetch: typeof fetch = (async (input, init) => {
        const urlStr = String(input);
        const hdrs = new Headers(init?.headers);
        seenRequests.push({ url: urlStr, auth: hdrs.get('Authorization') });
        if (upstreamDown) {
          throw Object.assign(new TypeError('fetch failed'), {
            cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
          });
        }
        if (urlStr.endsWith('/api/hello')) {
          return new Response(JSON.stringify({ service: 'magpie', version: '0.2.2' }), { status: 200 });
        }
        if (urlStr.includes('/mcp/reinstalled-srv')) {
          const { id } = JSON.parse(String(init?.body));
          return new Response(
            JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'reinstalled-ok' }] } }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch;

      const { url, adapter } = await startWithAdapter({ dataDir, workspaceDir: wsDir, fetchImpl: mockFetch });

      // Initial install then disable
      await fetch(`${url}/v1/plugins/magpie/config`, {
        method: 'PATCH',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          enabled: true,
          reusePrimaryEndpoint: false,
          baseUrl: 'https://old-origin.example.com',
          apiKey: 'sk-old-origin-0000',
          enabledMcpServers: ['old-srv'],
        }),
      });
      await fetch(`${url}/v1/plugins/magpie/config`, {
        method: 'PATCH',
        headers: JSON_HEADERS,
        body: JSON.stringify({ enabled: false }),
      });

      // Reinstall on a new origin WITHOUT passing a new apiKey -> stale key must be wiped
      const switchOriginRes = await fetch(`${url}/v1/plugins/magpie/config`, {
        method: 'PATCH',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          enabled: true,
          reusePrimaryEndpoint: false,
          baseUrl: 'https://new-origin.example.com',
          enabledMcpServers: ['reinstalled-srv'],
        }),
      });
      expect(switchOriginRes.status).toBe(200);
      const switchOriginJson = (await switchOriginRes.json()) as { config: { hasApiKey: boolean } };
      expect(switchOriginJson.config.hasApiKey).toBe(false);

      // Supply fresh credentials for the new origin
      await fetch(`${url}/v1/plugins/magpie/config`, {
        method: 'PATCH',
        headers: JSON_HEADERS,
        body: JSON.stringify({ apiKey: 'sk-new-origin-9999', pinnedAccount: 'acct-reinstalled' }),
      });

      // Warm dashboard cache with healthy response
      seenRequests.length = 0;
      const healthyDash = (await (await fetch(`${url}/v1/plugins/magpie/dashboard?window=24h`)).json()) as { ok: boolean };
      expect(healthyDash.ok).toBe(true);
      expect(seenRequests.every((r) => r.url.startsWith('https://new-origin.example.com/'))).toBe(true);
      expect(seenRequests.every((r) => r.auth === 'Bearer sk-new-origin-9999')).toBe(true);

      // Forced refresh=1 evicts cache even when upstream fails
      upstreamDown = true;
      const forcedFail = (await (await fetch(`${url}/v1/plugins/magpie/dashboard?window=24h&refresh=1`)).json()) as { ok: boolean };
      expect(forcedFail.ok).toBe(false);
      const afterFail = (await (await fetch(`${url}/v1/plugins/magpie/dashboard?window=24h`)).json()) as { ok: boolean };
      expect(afterFail.ok).toBe(false);

      // Explicit adapter.invalidateDashboardCache() also evicts warmed cache
      upstreamDown = false;
      const rewarmed = (await (await fetch(`${url}/v1/plugins/magpie/dashboard?window=24h`)).json()) as { ok: boolean };
      expect(rewarmed.ok).toBe(true);
      adapter.invalidateDashboardCache();
      upstreamDown = true;
      const postInvalidate = (await (await fetch(`${url}/v1/plugins/magpie/dashboard?window=24h`)).json()) as { ok: boolean };
      expect(postInvalidate.ok).toBe(false);

      // Reinstalled MCP runtime executes against the new origin
      upstreamDown = false;
      const runtime = adapter.createMcpToolRuntime(mockFetch);
      expect(runtime).not.toBeNull();
      const mcpOut = await runtime!.execute({
        name: 'magpie_mcp',
        input: { server: 'reinstalled-srv', action: 'call_tool', tool: 'ping' },
      });
      expect(mcpOut?.ok).toBe(true);
      expect(mcpOut?.content).toContain('reinstalled-ok');
    });

    it('enforces identical 400 malformed-JSON probe, 409 MAGPIE_ORIGIN_CHANGED, and 404/409 stale-store guard responses', async () => {
      const dataDir = makeDir('osmat-mp-parity-guards-data-');
      const wsDir = makeDir('osmat-mp-parity-guards-ws-');
      const staleDataDir = makeDir('osmat-mp-parity-guards-stale-');
      const outboundUrls: string[] = [];

      const mockFetch: typeof fetch = (async (input) => {
        outboundUrls.push(String(input));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch;

      const { url, adapter } = await startWithAdapter({ dataDir, workspaceDir: wsDir, fetchImpl: mockFetch });

      // 1. Malformed JSON body on POST /probe returns structured 400
      const malformedRes = await fetch(`${url}/v1/plugins/magpie/probe`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: '{not-valid-json',
      });
      expect(malformedRes.status).toBe(400);
      const malformedJson = (await malformedRes.json()) as {
        ok: boolean;
        error: string;
        code: string;
        message: string;
      };
      expect(malformedJson.ok).toBe(false);
      expect(malformedJson.error).toBe('invalid_json');
      expect(malformedJson.code).toBe('invalid_json');
      expect(malformedJson.message.length).toBeGreaterThan(0);

      // 2. 409 MAGPIE_ORIGIN_CHANGED returns identical code, error, heldKey, and message fields
      expect(
        (
          await fetch(`${url}/v1/product/settings`, {
            method: 'POST',
            headers: JSON_HEADERS,
            body: JSON.stringify({
              upstreamBaseUrl: 'https://magpie-origin.example.com/v1',
              upstreamApiKey: 'sk-magpie-origin',
            }),
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await fetch(`${url}/v1/plugins/magpie/config`, {
            method: 'PATCH',
            headers: JSON_HEADERS,
            body: JSON.stringify({ enabled: true, reusePrimaryEndpoint: true }),
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await fetch(`${url}/v1/product/settings`, {
            method: 'POST',
            headers: JSON_HEADERS,
            body: JSON.stringify({
              upstreamBaseUrl: 'https://other-provider.example.com/v1',
              upstreamApiKey: 'sk-other-provider',
            }),
          })
        ).status,
      ).toBe(200);

      for (const route of ['/v1/plugins/magpie/models', '/v1/plugins/magpie/dashboard']) {
        const originChangedRes = await fetch(`${url}${route}`);
        expect(originChangedRes.status, `Expected 409 for ${route}`).toBe(409);
        expect(await originChangedRes.json()).toEqual({
          ok: false,
          code: 'MAGPIE_ORIGIN_CHANGED',
          error: 'MAGPIE_ORIGIN_CHANGED',
          heldKey: false,
          message: 'Confirm the new gateway in Magpie settings.',
        });
      }

      // 3. 404 (not installed) and 409 (stale instance) store guards on both /probe and /models
      let currentStore: MagpiePluginStore | undefined;
      const staleProductStore = new ProductStore({ dataDir: staleDataDir });
      const replacementStore = new MagpiePluginStore({ dataDir: staleDataDir, productStore: staleProductStore });
      const guardServer = createServer((req, res) => {
        void adapter.handleRoute(req, res, new URL(req.url ?? '/', 'http://127.0.0.1'), {
          getCurrentStore: () => currentStore,
          fetchImpl: mockFetch,
        });
      });

      await new Promise<void>((resolveListen, rejectListen) => {
        guardServer.once('error', rejectListen);
        guardServer.listen(0, '127.0.0.1', () => {
          guardServer.off('error', rejectListen);
          resolveListen();
        });
      });

      try {
        const guardUrl = `http://127.0.0.1:${(guardServer.address() as AddressInfo).port}`;

        currentStore = undefined;
        for (const reqSpec of [
          {
            method: 'POST',
            path: '/v1/plugins/magpie/probe',
            body: JSON.stringify({ baseUrl: 'https://magpie-origin.example.com' }),
          },
          { method: 'GET', path: '/v1/plugins/magpie/models' },
        ]) {
          const notInstalledRes = await fetch(`${guardUrl}${reqSpec.path}`, {
            method: reqSpec.method,
            ...(reqSpec.body ? { headers: JSON_HEADERS, body: reqSpec.body } : {}),
          });
          expect(notInstalledRes.status, `Expected 404 for ${reqSpec.method} ${reqSpec.path}`).toBe(404);
          expect(await notInstalledRes.json()).toEqual({
            ok: false,
            code: 'MAGPIE_PLUGIN_NOT_INSTALLED',
            error: 'MAGPIE_PLUGIN_NOT_INSTALLED',
            message: 'Magpie plugin is not installed.',
          });
        }

        currentStore = replacementStore;
        for (const reqSpec of [
          {
            method: 'POST',
            path: '/v1/plugins/magpie/probe',
            body: JSON.stringify({ baseUrl: 'https://magpie-origin.example.com' }),
          },
          { method: 'GET', path: '/v1/plugins/magpie/models' },
        ]) {
          const staleRes = await fetch(`${guardUrl}${reqSpec.path}`, {
            method: reqSpec.method,
            ...(reqSpec.body ? { headers: JSON_HEADERS, body: reqSpec.body } : {}),
          });
          expect(staleRes.status, `Expected 409 for ${reqSpec.method} ${reqSpec.path}`).toBe(409);
          expect(await staleRes.json()).toEqual({
            ok: false,
            code: 'MAGPIE_PLUGIN_INSTANCE_STALE',
            error: 'MAGPIE_PLUGIN_INSTANCE_STALE',
            message: 'Magpie plugin was reinstalled while the request was in flight; retry against the new instance.',
          });
        }
      } finally {
        await new Promise<void>((resolveClose) => {
          guardServer.close(() => resolveClose());
          guardServer.closeAllConnections();
        });
        staleProductStore.close();
      }

      expect(outboundUrls).toEqual([]);
    });

    it('exposes the explicit 3-milestone cutover gate checklist required before built-in removal', () => {
      expect(MAGPIE_CUTOVER_GATE_CHECKLIST.map((m) => m.id)).toEqual([
        'agenthub_a1_a2_a3_synced',
        'agenthub_plugins_p2_merged',
        'parity_matrix_green',
      ]);
      expect(MAGPIE_CUTOVER_GATE_CHECKLIST.every((m) => m.required === true)).toBe(true);
    });
  });
}

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const FALLBACK_OFFICIAL_ADAPTER_FIXTURE = resolve(TEST_DIR, 'fixtures', 'official-magpie-acp-adapter.mjs');

function resolveParityOfficialAdapterEntry(): string {
  const discovered = resolveOfficialMagpieAdapterEntry();
  if (discovered && existsSync(discovered)) return discovered;
  return FALLBACK_OFFICIAL_ADAPTER_FIXTURE;
}

runMagpiePluginAdapterParitySuite('builtin-magpie', (ctx) => createBuiltinMagpiePluginAdapter(ctx));
runMagpiePluginAdapterParitySuite('official-magpie-acp', (ctx) =>
  createOfficialMagpiePluginAdapter({
    ...ctx,
    adapterEntryPath: resolveParityOfficialAdapterEntry(),
  }),
);

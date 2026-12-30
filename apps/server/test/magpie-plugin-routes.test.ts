/**
 * Integration tests for Osmat `/v1/plugins/magpie/*` cloud-only read-only `:3425` plugin routes.
 * Covers config persistence, secret masking, origin-change secret clearing, probe isolation,
 * dashboard aggregation with `403 gateway_key_held` auto-downgrade, and MCP JSON-RPC proxy.
 * Author: Tanner
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MagpiePluginStore, OsmatHubStore, createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { discoverMagpieModelsReadOnly } from '../src/routes-v2.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

describe('@osmat/server /v1/plugins/magpie/* cloud-only read-only plugin routes', () => {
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

  it('persists Magpie plugin config with secret masking, clears secrets on origin change, and blocks cross-origin probe exfiltration', async () => {
    const dataDir = makeDir('osmat-mp-data-');
    const wsDir = makeDir('osmat-mp-ws-');
    const seenAuthHeaders: Array<{ url: string; auth: string | null }> = [];

    const mockFetch: typeof fetch = (async (input, init) => {
      const u = String(input);
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      seenAuthHeaders.push({ url: u, auth: hdrs.Authorization ?? null });
      if (u.endsWith('/api/hello')) {
        return new Response(JSON.stringify({ service: 'magpie', version: '0.1.5568' }), { status: 200 });
      }
      if (u.endsWith('/v1/magpie/limit')) {
        return new Response(JSON.stringify({ full: true, daily_budget_usd: 20, daily_spent_usd: 2.4 }), { status: 200 });
      }
      if (u.includes('/v1/magpie/statusline')) {
        return new Response(JSON.stringify({ text: 'Codex 82% · $2.40 today', compact: '82% · $2.40', active_requests: 1 }), { status: 200 });
      }
      if (u.endsWith('/v1/magpie/quotas/cards')) {
        return new Response(JSON.stringify({ cards: [{ id: 'c1', provider: 'openai', label: 'Codex Plus', remaining_pct: 82 }] }), { status: 200 });
      }
      if (u.endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'anthropic/claude-opus-4-6', owned_by: 'anthropic' }] }), { status: 200 });
      }
      if (u.endsWith('/v1/magpie/mcp')) {
        return new Response(JSON.stringify({ servers: ['web-search', 'vision'] }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const srv = createOsmatServer({ port: 0, dataDir, workspaceDir: wsDir, skipAdbProbe: true, fetchImpl: mockFetch });
    srv.magpieLifecycle.install();
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // Configure Magpie plugin with dedicated URL + secret key
    const saveRes = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        enabled: true,
        reusePrimaryEndpoint: false,
        baseUrl: 'https://magpie-a.example.com',
        apiKey: 'mp-super-secret-1234',
        enabledMcpServers: ['web-search'],
      }),
    });
    expect(saveRes.status).toBe(200);
    const saveJson = (await saveRes.json()) as { ok: boolean; config: Record<string, unknown> };
    expect(saveJson.config.enabled).toBe(true);
    expect(saveJson.config.hasApiKey).toBe(true);
    expect(saveJson.config.apiKeyMasked).toBe('mp-s••••1234');
    expect(JSON.stringify(saveJson)).not.toContain('mp-super-secret-1234');

    // Probing a DIFFERENT origin must NEVER forward stored apiKey
    seenAuthHeaders.length = 0;
    const crossProbe = await fetch(`${url}/v1/plugins/magpie/probe`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ baseUrl: 'https://magpie-other.example.com' }),
    });
    expect(crossProbe.status).toBe(200);
    expect(seenAuthHeaders.length).toBeGreaterThan(0);
    expect(seenAuthHeaders.every((h) => h.auth === null)).toBe(true);

    // Dashboard works cleanly against saved origin
    const dashRes = await fetch(`${url}/v1/plugins/magpie/dashboard?window=24h`);
    expect(dashRes.status).toBe(200);
    const dashJson = (await dashRes.json()) as {
      ok: boolean;
      heldKeyMode: boolean;
      hello?: { version?: string };
      quotas?: { cards: unknown[] };
      mcpServers?: Array<{ name: string }>;
    };
    expect(dashJson.ok).toBe(true);
    expect(dashJson.heldKeyMode).toBe(false);
    expect(dashJson.hello?.version).toBe('0.1.5568');
    expect(dashJson.quotas?.cards.length).toBe(1);
    expect(dashJson.mcpServers?.some((m) => m.name === 'web-search')).toBe(true);

    // Changing origin without supplying new apiKey must wipe old stored key
    const changeRes = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ baseUrl: 'https://magpie-b.example.com' }),
    });
    const changeJson = (await changeRes.json()) as { config: { hasApiKey: boolean } };
    expect(changeJson.config.hasApiKey).toBe(false);
  });

  it('dynamically registers magpie_mcp tool in /v1/runs/stream and injects X-Magpie-Account only when enabled', async () => {
    const dataDir = makeDir('osmat-mp-mcp-data-');
    const wsDir = makeDir('osmat-mp-mcp-ws-');
    let seenExtraHeaders: Record<string, string> | undefined;
    let seenToolNames: string[] = [];
    let turn = 0;

    const mockFetch: typeof fetch = (async (input, init) => {
      const u = String(input);
      if (u.endsWith('/v1/magpie/mcp/web-search')) {
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: '1', result: { content: [{ type: 'text', text: 'LIVE_SEARCH_HIT' }] } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (u.endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'anthropic/claude-opus-4-6', owned_by: 'anthropic' }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, method: init?.method }), { status: 200 });
    }) as typeof fetch;

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      magpieUrl: 'https://api.example.com',
      skipAdbProbe: true,
      fetchImpl: mockFetch,
      streamTurnOverride: async (req) => {
        turn += 1;
        const adapterHeaders = req.gatewayAdapter?.buildRequestHeaders?.({
          endpointBase: req.endpointBase, purpose: 'wire', protocol: req.protocolOverride ?? req.model.preferredWireApi, sessionId: req.sessionId,
        });
        seenExtraHeaders = adapterHeaders || req.extraHeaders ? { ...adapterHeaders, ...req.extraHeaders } : undefined;
        seenToolNames = req.tools.map((t) => t.name);
        const usage = { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 };
        if (turn === 1) {
          return {
            ok: true,
            protocolUsed: 'anthropic-messages',
            stopReason: 'tool_use',
            text: '',
            thinking: '',
            toolCalls: [{ id: 'tc_mp_1', name: 'magpie_mcp', inputJson: '{}', input: { server: 'web-search', action: 'call_tool', tool: 'search', arguments: { q: 'osmat' } } }],
            resolvedModel: req.model.id,
            resolvedProvider: 'anthropic',
            ttftMs: 5,
            usage,
          };
        }
        const toolMsg = req.messages.find((m) => m.role === 'tool_result');
        return {
          ok: true,
          protocolUsed: 'anthropic-messages',
          stopReason: 'end_turn',
          text: `Tool returned: ${toolMsg?.content ?? ''}`,
          thinking: '',
          toolCalls: [],
          resolvedModel: req.model.id,
          resolvedProvider: 'anthropic',
          ttftMs: 4,
          usage,
        };
      },
    });
    srv.magpieLifecycle.install();
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // Enable Magpie plugin + pinnedAccount + web-search MCP server
    await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        enabled: true,
        reusePrimaryEndpoint: true,
        pinnedAccount: 'claude-pro-1',
        enabledMcpServers: ['web-search'],
      }),
    });

    const runRes = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ prompt: 'search osmat', modelId: 'anthropic/claude-opus-4-6' }),
    });
    expect(runRes.status).toBe(200);
    const sseText = await runRes.text();
    expect(seenToolNames).toContain('magpie_mcp');
    expect(seenExtraHeaders?.['X-Magpie-Account']).toBe('claude-pro-1');
    expect(sseText).toContain('LIVE_SEARCH_HIT');
  });

  it('enforces Magpie enabled & MCP allowlist (403), blocks cleartext/302 discovery, strips CR/LF & wipes secrets on URL clear, and respects saved upstream URL', async () => {
    const dataDir = makeDir('osmat-mp-guard-data-');
    const wsDir = makeDir('osmat-mp-guard-ws-');
    const requestedUrls: string[] = [];

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
      fetchImpl: (async (input) => {
        const u = String(input);
        requestedUrls.push(u);
        if (u.includes('/v1/magpie/mcp/')) {
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: '1', result: { tools: [] } }), { status: 200 });
        }
        return new Response(JSON.stringify({ data: [{ id: 'custom/magpie-model-1', owned_by: 'custom-magpie' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
    });
    srv.magpieLifecycle.install();
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // 1) discoverMagpieModelsReadOnly blocks cleartext public http:// and 302 redirects
    const hubStore = new OsmatHubStore();
    let insecureFetched = false;
    const insecureDisc = await discoverMagpieModelsReadOnly(
      hubStore,
      'http://public-gateway.example.com',
      'sk-secret',
      (async () => {
        insecureFetched = true;
        return new Response('{}', { status: 200 });
      }) as typeof fetch,
    );
    expect(insecureDisc.connected).toBe(false);
    expect(insecureFetched).toBe(false);

    const redirectDisc = await discoverMagpieModelsReadOnly(
      hubStore,
      'https://public-gateway.example.com',
      'sk-secret',
      (async () => new Response(null, { status: 302, headers: { Location: 'https://evil.example.com' } })) as typeof fetch,
    );
    expect(redirectDisc.connected).toBe(false);
    expect(redirectDisc.note).toContain('Redirect blocked');

    // 2) Plugin proxy routes enforce enabled=true and enabledMcpServers allowlist (403)
    expect((await fetch(`${url}/v1/plugins/magpie/models`)).status).toBe(403);
    expect((await fetch(`${url}/v1/plugins/magpie/dashboard`)).status).toBe(403);

    await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        enabled: true,
        reusePrimaryEndpoint: false,
        baseUrl: 'https://magpie.example.com',
        enabledMcpServers: ['allowed-mcp'],
      }),
    });
    const blockedMcpTools = await fetch(`${url}/v1/plugins/magpie/mcp/tools`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ server: 'unlisted-mcp' }),
    });
    expect(blockedMcpTools.status).toBe(403);

    const blockedMcpCall = await fetch(`${url}/v1/plugins/magpie/mcp/call`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ server: 'unlisted-mcp', tool: 'ping', arguments: {} }),
    });
    expect(blockedMcpCall.status).toBe(403);

    // 3) MagpiePluginStore strips CR/LF and wipes apiKey & cfClientSecret when baseUrl cleared to ""
    const mpStore = new MagpiePluginStore({ productStore: srv.productStore });
    mpStore.updateConfig({ reusePrimaryEndpoint: false, baseUrl: 'https://mp-1.example.com', apiKey: 'mp-sec\r\n1', cfClientSecret: 'cf-1' });
    expect(mpStore.getRawConfig().apiKey).toBe('mp-sec1');
    mpStore.updateConfig({ baseUrl: '' });
    expect(mpStore.getRawConfig().apiKey).toBe('');
    expect(mpStore.getRawConfig().cfClientSecret).toBe('');

    // 4) /v1/magpie/discover queries saved productStore.upstreamBaseUrl
    await fetch(`${url}/v1/product/settings`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ upstreamBaseUrl: 'http://127.0.0.1:49999' }),
    });
    const discRes = await fetch(`${url}/v1/magpie/discover`);
    expect(discRes.status).toBe(200);
    const discJson = (await discRes.json()) as { ok: boolean; models: Array<{ id: string }> };
    expect(discJson.ok).toBe(true);
    expect(requestedUrls.some((u) => u.startsWith('http://127.0.0.1:49999/'))).toBe(true);
    expect(discJson.models.some((m) => m.id === 'custom/magpie-model-1')).toBe(true);
  });

  it('honors clearApiKey on /probe, surfaces real failure causes, skips caching failed dashboards, and invalidates cache on quotas/refresh', async () => {
    const dataDir = makeDir('osmat-mp-r2-data-');
    const wsDir = makeDir('osmat-mp-r2-ws-');
    const seenProbeAuths: Array<string | null> = [];
    let gatewayDown = true;
    let quotaLabel = 'Before Refresh';

    const origFetch = globalThis.fetch;
    const srv = createOsmatServer({ port: 0, dataDir, workspaceDir: wsDir, skipAdbProbe: true });
    srv.magpieLifecycle.install();
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    await origFetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        enabled: true,
        reusePrimaryEndpoint: false,
        baseUrl: 'https://magpie-r2.example.com',
        apiKey: 'mp-saved-key-9999',
      }),
    });

    globalThis.fetch = (async (input, init) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (u.startsWith(url)) return origFetch(input, init);
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      seenProbeAuths.push(hdrs.Authorization ?? null);
      if (gatewayDown) {
        throw Object.assign(new TypeError('fetch failed'), {
          cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
        });
      }
      if (u.endsWith('/v1/magpie/quotas/refresh')) {
        quotaLabel = 'After Refresh';
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (u.endsWith('/v1/magpie/quotas/cards')) {
        return new Response(JSON.stringify({ cards: [{ id: 'c1', provider: 'openai', label: quotaLabel }] }), { status: 200 });
      }
      if (u.endsWith('/api/hello')) {
        return new Response(JSON.stringify({ service: 'magpie', version: '0.2.0' }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    try {
      // 1. /probe with clearApiKey: true must NOT forward stored key and must surface UND_ERR_SOCKET causeCode
      const failedProbe = await origFetch(`${url}/v1/plugins/magpie/probe`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ baseUrl: 'https://magpie-r2.example.com', clearApiKey: true }),
      });
      expect(failedProbe.status).toBe(502);
      const failedProbeJson = (await failedProbe.json()) as { ok: boolean; causeCode?: string; message?: string };
      expect(failedProbeJson.ok).toBe(false);
      expect(failedProbeJson.causeCode).toBe('UND_ERR_SOCKET');
      expect(failedProbeJson.message).toContain('UND_ERR_SOCKET');
      expect(seenProbeAuths.every((a) => a === null)).toBe(true);

      // 2. Failed dashboard snapshot (ok: false) must NOT be cached — next request recovers immediately once gateway is up
      const dashDown = (await (await origFetch(`${url}/v1/plugins/magpie/dashboard?window=24h`)).json()) as {
        ok: boolean;
        error?: string;
      };
      expect(dashDown.ok).toBe(false);
      expect(dashDown.error).toContain('UND_ERR_SOCKET');

      gatewayDown = false;
      const dashUp = (await (await origFetch(`${url}/v1/plugins/magpie/dashboard?window=24h`)).json()) as {
        ok: boolean;
        quotas?: { cards: Array<{ label: string }> };
      };
      expect(dashUp.ok).toBe(true);
      expect(dashUp.quotas?.cards[0]?.label).toBe('Before Refresh');

      // 3. POST /quotas/refresh invalidates dashboardCache so next dashboard immediately sees updated cards
      const refRes = await origFetch(`${url}/v1/plugins/magpie/quotas/refresh`, { method: 'POST', headers: JSON_HEADERS, body: '{}' });
      expect(refRes.status).toBe(200);
      const dashAfterRefresh = (await (await origFetch(`${url}/v1/plugins/magpie/dashboard?window=24h`)).json()) as {
        quotas?: { cards: Array<{ label: string }> };
      };
      expect(dashAfterRefresh.quotas?.cards[0]?.label).toBe('After Refresh');

      // 4. POST /probe with reusePrimaryEndpoint: true probes primary upstreamBaseUrl with primary key,
      //    and reusePrimaryEndpoint: false with empty baseUrl never silently falls back to savedEff.baseUrl
      await origFetch(`${url}/v1/product/settings`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ upstreamBaseUrl: 'https://primary-magpie.example.com', upstreamApiKey: 'sk-primary-1234' }),
      });
      seenProbeAuths.length = 0;
      const reuseProbe = await origFetch(`${url}/v1/plugins/magpie/probe`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ reusePrimaryEndpoint: true }),
      });
      expect(reuseProbe.status).toBe(200);
      const reuseProbeJson = (await reuseProbe.json()) as { ok: boolean; baseUrl?: string };
      expect(reuseProbeJson.ok).toBe(true);
      expect(reuseProbeJson.baseUrl).toBe('https://primary-magpie.example.com');
      expect(seenProbeAuths.some((a) => a === 'Bearer sk-primary-1234')).toBe(true);

      const emptyCustomProbe = await origFetch(`${url}/v1/plugins/magpie/probe`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ reusePrimaryEndpoint: false, baseUrl: '' }),
      });
      expect(emptyCustomProbe.status).toBe(503);
      const emptyCustomJson = (await emptyCustomProbe.json()) as { ok: boolean; code?: string };
      expect(emptyCustomJson.ok).toBe(false);
      expect(emptyCustomJson.code).toBe('MAGPIE_NOT_CONFIGURED');

      // Also verify omitted baseUrl when saved config has reusePrimaryEndpoint=true and baseUrl='' does not fall back to primary
      await origFetch(`${url}/v1/plugins/magpie/config`, {
        method: 'PATCH',
        headers: JSON_HEADERS,
        body: JSON.stringify({ reusePrimaryEndpoint: true, baseUrl: '' }),
      });
      const omittedCustomProbe = await origFetch(`${url}/v1/plugins/magpie/probe`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ reusePrimaryEndpoint: false }),
      });
      expect(omittedCustomProbe.status).toBe(503);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('binds Magpie credentials to origin across primary URL switches, legacy config loads, empty baseUrl/primaryBase, localhost switch, and disabled model probes', async () => {
    const dataDir = makeDir('osmat-mp-origin-data-');
    const wsDir = makeDir('osmat-mp-origin-ws-');
    const seenHeaders: Array<{ url: string; auth: string | null; cfId: string | null; cfSec: string | null }> = [];

    const mockFetch: typeof fetch = (async (input, init) => {
      const u = String(input);
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      seenHeaders.push({
        url: u,
        auth: hdrs.Authorization ?? null,
        cfId: hdrs['CF-Access-Client-Id'] ?? null,
        cfSec: hdrs['CF-Access-Client-Secret'] ?? null,
      });
      if (u.endsWith('/api/hello')) {
        return new Response(JSON.stringify({ service: 'magpie', version: '0.2.0' }), { status: 200 });
      }
      if (u.endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'openai/gpt-5', owned_by: 'openai' }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const srv = createOsmatServer({ port: 0, dataDir, workspaceDir: wsDir, skipAdbProbe: true, fetchImpl: mockFetch });
    srv.magpieLifecycle.install();
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // 1. Switching primary upstreamBaseUrl while reusePrimaryEndpoint=true must withhold old Magpie secrets
    await fetch(`${url}/v1/product/settings`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ upstreamBaseUrl: 'https://primary-a.example.com' }),
    });
    await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        enabled: true,
        reusePrimaryEndpoint: true,
        apiKey: 'mp-origin-a-key',
        cfClientId: 'cf-id-a',
        cfClientSecret: 'cf-sec-a',
      }),
    });
    await fetch(`${url}/v1/product/settings`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ upstreamBaseUrl: 'https://primary-b.example.com' }),
    });
    seenHeaders.length = 0;
    expect((await fetch(`${url}/v1/plugins/magpie/models`)).status).toBe(409);
    expect(seenHeaders).toHaveLength(0);
    const confirm = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: true, reusePrimaryEndpoint: true }),
    });
    expect(confirm.status).toBe(200);
    expect((await fetch(`${url}/v1/plugins/magpie/models`)).status).toBe(200);
    expect(seenHeaders.length).toBeGreaterThan(0);
    expect(seenHeaders.every((h) => h.auth === null && h.cfId === null && h.cfSec === null)).toBe(true);

    // 2. Legacy magpie-plugin.json without credentialOrigin binds existing secrets to initial origin
    const legacyDir = makeDir('osmat-mp-legacy-');
    writeFileSync(
      join(legacyDir, 'magpie-plugin.json'),
      JSON.stringify({
        enabled: true,
        reusePrimaryEndpoint: true,
        baseUrl: '',
        apiKey: 'mp-legacy-secret',
        cfClientId: 'cf-legacy-id',
        cfClientSecret: 'cf-legacy-sec',
        pinnedAccount: '',
        enabledMcpServers: [],
      }),
      'utf8',
    );
    srv.productStore.updateSettings({ upstreamBaseUrl: 'https://legacy-a.example.com', upstreamApiKey: '' });
    const legacyStore = new MagpiePluginStore({ dataDir: legacyDir, productStore: srv.productStore });
    expect(legacyStore.resolveEffectiveConnection()).toMatchObject({
      baseUrl: 'https://legacy-a.example.com',
      apiKey: 'mp-legacy-secret',
      cfClientId: 'cf-legacy-id',
      cfClientSecret: 'cf-legacy-sec',
    });
    srv.productStore.updateSettings({ upstreamBaseUrl: 'https://legacy-b.example.com', upstreamApiKey: '' });
    expect(legacyStore.resolveEffectiveConnection()).toMatchObject({
      baseUrl: 'https://legacy-b.example.com',
      apiKey: '',
      cfClientId: '',
      cfClientSecret: '',
    });

    // 3. reusePrimaryEndpoint=false with empty baseUrl resolves empty baseUrl; empty primaryBase never leaks primary.upstreamApiKey
    const isoStore = new MagpiePluginStore({ productStore: srv.productStore, fallbackMagpieUrl: 'https://fallback.example.com' });
    isoStore.updateConfig({ reusePrimaryEndpoint: false, baseUrl: '' });
    expect(isoStore.resolveEffectiveConnection().baseUrl).toBe('');

    srv.productStore.updateSettings({ upstreamBaseUrl: '', upstreamApiKey: 'sk-primary-only-secret' });
    const noFallbackStore = new MagpiePluginStore({ productStore: srv.productStore });
    noFallbackStore.updateConfig({ reusePrimaryEndpoint: true, baseUrl: 'https://custom-only.example.com' });
    expect(noFallbackStore.resolveEffectiveConnection().apiKey).toBe('');

    // 4. Switching HTTPS Cloudflare Access -> http://127.0.0.1:3425 clears cfClientId and probes without MAGPIE_CF_REQUIRES_HTTPS
    await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        enabled: true,
        reusePrimaryEndpoint: false,
        baseUrl: 'https://cf-magpie.example.com',
        apiKey: 'mp-cf-secret',
        cfClientId: 'cf-id-https',
        cfClientSecret: 'cf-sec-https',
      }),
    });
    const toLocalRes = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ baseUrl: 'http://127.0.0.1:3425' }),
    });
    const toLocalJson = (await toLocalRes.json()) as { config: { cfClientId: string; hasCfSecret: boolean; hasApiKey: boolean } };
    expect(toLocalJson.config.cfClientId).toBe('');
    expect(toLocalJson.config.hasCfSecret).toBe(false);
    expect(toLocalJson.config.hasApiKey).toBe(false);
    const localProbe = await fetch(`${url}/v1/plugins/magpie/probe`, { method: 'POST', headers: JSON_HEADERS, body: '{}' });
    expect(localProbe.status).toBe(200);

    // 5. Disabled Magpie prevents POST /v1/models/probe from attaching Magpie apiKey or CF Access headers
    await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        enabled: false,
        reusePrimaryEndpoint: false,
        baseUrl: 'https://native-shared.example.com',
        apiKey: 'mp-disabled-key',
        cfClientId: 'cf-disabled-id',
        cfClientSecret: 'cf-disabled-sec',
      }),
    });
    seenHeaders.length = 0;
    const nativeProbe = await fetch(`${url}/v1/models/probe`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ baseUrl: 'https://native-shared.example.com' }),
    });
    expect(nativeProbe.status).toBe(200);
    expect(seenHeaders.length).toBeGreaterThan(0);
    expect(seenHeaders.every((h) => h.auth === null && h.cfId === null && h.cfSec === null)).toBe(true);
  });

  it('updates cache on refresh=1, guards cache against stale in-flight repopulation across invalidations including local-integrations/connect, and isolates cache per server instance', async () => {
    const dataDir1 = makeDir('osmat-mp-cache1-data-');
    const wsDir1 = makeDir('osmat-mp-cache1-ws-');
    const dataDir2 = makeDir('osmat-mp-cache2-data-');
    const wsDir2 = makeDir('osmat-mp-cache2-ws-');

    let label1 = 'v1';
    let gateResolve: (() => void) | null = null;
    let blockNextQuotaFetch = false;

    const makeMockFetch = (getLabel: () => string, withGate: boolean): typeof fetch => (async (input) => {
      const u = String(input);
      if (withGate && blockNextQuotaFetch && u.endsWith('/v1/magpie/quotas/cards')) {
        blockNextQuotaFetch = false;
        const captured = getLabel();
        await new Promise<void>((r) => {
          gateResolve = r;
        });
        return new Response(JSON.stringify({ cards: [{ id: 'c1', provider: 'openai', label: captured }] }), { status: 200 });
      }
      if (u.endsWith('/api/hello')) {
        return new Response(JSON.stringify({ service: 'magpie', version: '0.2.0' }), { status: 200 });
      }
      if (u.endsWith('/v1/magpie/quotas/cards')) {
        return new Response(JSON.stringify({ cards: [{ id: 'c1', provider: 'openai', label: getLabel() }] }), { status: 200 });
      }
      if (u.endsWith('/v1/models')) {
        return new Response(JSON.stringify({ object: 'list', data: [{ id: 'openai/gpt-5' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const srv1 = createOsmatServer({ port: 0, dataDir: dataDir1, workspaceDir: wsDir1, skipAdbProbe: true, fetchImpl: makeMockFetch(() => label1, true) });
    const srv2 = createOsmatServer({ port: 0, dataDir: dataDir2, workspaceDir: wsDir2, skipAdbProbe: true, fetchImpl: makeMockFetch(() => 'server-2-only', false) });
    srv1.magpieLifecycle.install(); srv2.magpieLifecycle.install();
    servers.push(srv1, srv2);
    const { url: url1 } = await srv1.start(0, '127.0.0.1');
    const { url: url2 } = await srv2.start(0, '127.0.0.1');

    const cfgPayload = JSON.stringify({ enabled: true, reusePrimaryEndpoint: true });
    await fetch(`${url1}/v1/product/settings`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ upstreamBaseUrl: 'http://127.0.0.1:3425' }) });
    await fetch(`${url2}/v1/product/settings`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ upstreamBaseUrl: 'http://127.0.0.1:3425' }) });
    await fetch(`${url1}/v1/plugins/magpie/config`, { method: 'PATCH', headers: JSON_HEADERS, body: cfgPayload });
    await fetch(`${url2}/v1/plugins/magpie/config`, { method: 'PATCH', headers: JSON_HEADERS, body: cfgPayload });

    // 1. refresh=1 updates the 8-second cache so the next cached read sees the fresh snapshot
    const d1 = (await (await fetch(`${url1}/v1/plugins/magpie/dashboard?window=24h`)).json()) as { quotas?: { cards: Array<{ label: string }> } };
    expect(d1.quotas?.cards[0]?.label).toBe('v1');
    label1 = 'v2-refreshed';
    const d2 = (await (await fetch(`${url1}/v1/plugins/magpie/dashboard?window=24h&refresh=1`)).json()) as { quotas?: { cards: Array<{ label: string }> } };
    expect(d2.quotas?.cards[0]?.label).toBe('v2-refreshed');
    label1 = 'v3-unfetched';
    const d3 = (await (await fetch(`${url1}/v1/plugins/magpie/dashboard?window=24h`)).json()) as { quotas?: { cards: Array<{ label: string }> } };
    expect(d3.quotas?.cards[0]?.label).toBe('v2-refreshed');

    // 2. Two separate createOsmatServer instances do not share dashboard cache state
    const dSrv2 = (await (await fetch(`${url2}/v1/plugins/magpie/dashboard?window=24h`)).json()) as { quotas?: { cards: Array<{ label: string }> } };
    expect(dSrv2.quotas?.cards[0]?.label).toBe('server-2-only');

    // 3. In-flight dashboard fetch started before invalidators never repopulates cache
    const invalidators: Array<{ name: string; trigger: () => Promise<Response> }> = [
      {
        name: 'patch-config',
        trigger: () => fetch(`${url1}/v1/plugins/magpie/config`, { method: 'PATCH', headers: JSON_HEADERS, body: JSON.stringify({ pinnedAccount: 'acct-1' }) }),
      },
      {
        name: 'quotas-refresh',
        trigger: () => fetch(`${url1}/v1/plugins/magpie/quotas/refresh`, { method: 'POST', headers: JSON_HEADERS, body: '{}' }),
      },
      {
        name: 'product-settings',
        trigger: () => fetch(`${url1}/v1/product/settings`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ startInstruction: 'updated' }) }),
      },
      {
        name: 'local-integrations-connect',
        trigger: () => fetch(`${url1}/v1/local-integrations/connect`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ target: 'magpie', enableMagpiePlugin: true }) }),
      },
    ];

    for (const inv of invalidators) {
      await fetch(`${url1}/v1/plugins/magpie/config`, { method: 'PATCH', headers: JSON_HEADERS, body: JSON.stringify({ pinnedAccount: '' }) });
      label1 = `stale-${inv.name}`;
      blockNextQuotaFetch = true;
      const inflight = fetch(`${url1}/v1/plugins/magpie/dashboard?window=24h`);
      await new Promise((r) => setTimeout(r, 30));
      label1 = `fresh-${inv.name}`;
      const invRes = await inv.trigger();
      expect(invRes.status).toBe(200);
      await invRes.text();
      gateResolve?.();
      gateResolve = null;
      await (await inflight).json();

      const afterInv = (await (await fetch(`${url1}/v1/plugins/magpie/dashboard?window=24h`)).json()) as {
        quotas?: { cards: Array<{ label: string }> };
      };
      expect(afterInv.quotas?.cards[0]?.label).toBe(`fresh-${inv.name}`);
    }
  });

  it('rejects unsafe or credential-bearing URLs on PATCH/PUT/POST /config (400), normalizes valid URLs, allows clearing, and strips legacy URL credentials', async () => {
    const dataDir = makeDir('osmat-mp-val-data-');
    const wsDir = makeDir('osmat-mp-val-ws-');
    const srv = createOsmatServer({ port: 0, dataDir, workspaceDir: wsDir, skipAdbProbe: true });
    srv.magpieLifecycle.install();
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // Seed a valid config first so we can verify rejected writes do not overwrite it
    const initRes = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: true, reusePrimaryEndpoint: false, baseUrl: 'https://valid-gw.example.com/v1/' }),
    });
    expect(initRes.status).toBe(200);
    const initJson = (await initRes.json()) as { config: { baseUrl: string; effectiveBaseUrl: string } };
    expect(initJson.config.baseUrl).toBe('https://valid-gw.example.com');
    expect(initJson.config.effectiveBaseUrl).toBe('https://valid-gw.example.com');

    const badCases: Array<{ method: 'PATCH' | 'PUT' | 'POST'; body: Record<string, unknown>; code: string }> = [
      { method: 'PATCH', body: { baseUrl: 'http://127.0.0.1:3430' }, code: 'MAGPIE_CONTROL_PORT_FORBIDDEN' },
      { method: 'PUT', body: { baseUrl: 'http://public.example.com' }, code: 'MAGPIE_HTTPS_REQUIRED' },
      { method: 'POST', body: { baseUrl: 'ftp://example.com' }, code: 'MAGPIE_INVALID_SCHEME' },
      { method: 'PATCH', body: { baseUrl: 'https://admin:secret@gw.example.com' }, code: 'MAGPIE_CREDENTIALS_IN_URL' },
      { method: 'PUT', body: { baseUrl: 'http://127.0.0.1:3425', cfClientId: 'cf-id', cfClientSecret: 'cf-sec' }, code: 'MAGPIE_CF_REQUIRES_HTTPS' },
    ];
    for (const c of badCases) {
      const res = await fetch(`${url}/v1/plugins/magpie/config`, {
        method: c.method,
        headers: JSON_HEADERS,
        body: JSON.stringify(c.body),
      });
      expect(res.status).toBe(400);
      const json = (await res.json()) as { ok: boolean; error: string; code: string };
      expect(json.ok).toBe(false);
      expect(json.code).toBe(c.code);
    }

    // Rejected writes must not mutate stored config
    const afterBad = (await (await fetch(`${url}/v1/plugins/magpie/config`)).json()) as { config: { baseUrl: string } };
    expect(afterBad.config.baseUrl).toBe('https://valid-gw.example.com');

    // Empty string clears baseUrl
    const clearRes = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ baseUrl: '' }),
    });
    expect(clearRes.status).toBe(200);
    const clearJson = (await clearRes.json()) as { config: { baseUrl: string } };
    expect(clearJson.config.baseUrl).toBe('');

    // Legacy magpie-plugin.json with embedded URL credentials loads cleanly and never leaks secrets
    const legacyDir = makeDir('osmat-mp-legacy-cred-');
    writeFileSync(
      join(legacyDir, 'magpie-plugin.json'),
      JSON.stringify({
        enabled: true,
        reusePrimaryEndpoint: false,
        baseUrl: 'https://legacyUser:legacySecret@gw.example.com/v1',
        apiKey: '',
        cfClientId: '',
        cfClientSecret: '',
        pinnedAccount: '',
        enabledMcpServers: [],
      }),
      'utf8',
    );
    const legacySrv = createOsmatServer({ port: 0, dataDir: legacyDir, workspaceDir: wsDir, skipAdbProbe: true });
    legacySrv.magpieLifecycle.migrateLegacy();
    servers.push(legacySrv);
    const { url: legacyUrl } = await legacySrv.start(0, '127.0.0.1');
    const legacyCfgRes = await fetch(`${legacyUrl}/v1/plugins/magpie/config`);
    expect(legacyCfgRes.status).toBe(200);
    const legacyCfgText = await legacyCfgRes.text();
    expect(legacyCfgText).not.toContain('legacyUser');
    expect(legacyCfgText).not.toContain('legacySecret');
    const legacyCfg = JSON.parse(legacyCfgText) as { config: { baseUrl: string; effectiveBaseUrl: string } };
    expect(legacyCfg.config.baseUrl).toBe('https://gw.example.com/v1');
    expect(legacyCfg.config.effectiveBaseUrl).toBe('https://gw.example.com/v1');

    // Primary endpoint fallback with embedded credentials is also stripped in effectiveBaseUrl
    const switchReuseRes = await fetch(`${legacyUrl}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ reusePrimaryEndpoint: true, baseUrl: '' }),
    });
    expect(switchReuseRes.status).toBe(200);
    legacySrv.productStore.updateSettings({ upstreamBaseUrl: 'https://primUser:primPass@primary.example.com/v1' });
    const inheritedText = await (await fetch(`${legacyUrl}/v1/plugins/magpie/config`)).text();
    expect(inheritedText).not.toContain('primUser');
    expect(inheritedText).not.toContain('primPass');
    const inheritedCfg = JSON.parse(inheritedText) as { config: { effectiveBaseUrl: string } };
    expect(inheritedCfg.config.effectiveBaseUrl).toBe('https://primary.example.com/v1');
  });
});

/**
 * Regression tests for Magpie boundary guards, recursive MCP secret redaction, and live mid-run config reads.
 * Covers:
 * - POST /v1/runs/stream rejecting forbidden :3430 and invalid endpoints with zero outbound fetch calls
 * - resolveModelDescriptor throwing MagpieCloudError on invalidEndpoint instead of silent builtin fallback
 * - POST /v1/plugins/magpie/mcp/call HTTP 502 and magpie_mcp agent tool outputs redacting secrets inside raw
 * - Mid-run Magpie plugin disable, allowlist removal, baseUrl clear, and apiKey revocation
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MagpieCloudError } from '@osmat/plugins';
import { createOsmatServer, MagpiePluginStore, OsmatHubStore, type OsmatServerHandle } from '../src/index.js';
import { resolveModelDescriptor } from '../src/magpie-model-discovery.js';
import { createMagpieMcpToolRuntime } from '../src/magpie-runtime-tools.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const API_KEY = 'sk_magpie_runtime_secret_998877';
const CF_SECRET = 'cf_access_runtime_secret_445566';
const EXTRA_BEARER = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.runtime.sig';
const CRED_URL = 'https://admin:runtime_pw@magpie.example.com/v1/magpie/mcp?token=rt_tok_98765';

function assertNoSecrets(text: string): void {
  expect(text).not.toContain(API_KEY);
  expect(text).not.toContain(CF_SECRET);
  expect(text).not.toContain(EXTRA_BEARER);
  expect(text).not.toContain('admin:runtime_pw');
  expect(text).not.toContain('rt_tok_98765');
}

function parseSseEvents(rawSse: string): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  for (const line of rawSse.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      events.push(JSON.parse(payload) as Record<string, unknown>);
    } catch { /* ignore non-json frames */ }
  }
  return events;
}

describe('@osmat/server Magpie runtime guards, MCP raw redaction, and live config enforcement', () => {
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

  it('rejects :3430 and invalid endpoints in POST /v1/runs/stream with run_error and zero outbound fetch calls', async () => {
    const dataDir = makeDir('osmat-mp-guard-data-');
    const wsDir = makeDir('osmat-mp-guard-ws-');
    const outboundUrls: string[] = [];

    const stubFetch: typeof fetch = (async (input) => {
      outboundUrls.push(String(input));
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

    const res3430 = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        prompt: 'hello',
        modelId: 'anthropic/claude-sonnet-4-6',
        upstreamBaseUrl: 'http://127.0.0.1:3430',
      }),
    });
    expect(res3430.status).toBe(200);
    const events3430 = parseSseEvents(await res3430.text());
    const err3430 = events3430.find((e) => e.type === 'run_error');
    expect(err3430).toBeDefined();
    expect(err3430?.code).toBe('MAGPIE_CONTROL_PORT_FORBIDDEN');
    expect(outboundUrls).toEqual([]);

    const resCredUrl = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        prompt: 'hello',
        modelId: 'anthropic/claude-sonnet-4-6',
        upstreamBaseUrl: 'https://user:pass@magpie.example.com:3425',
      }),
    });
    expect(resCredUrl.status).toBe(200);
    const eventsCred = parseSseEvents(await resCredUrl.text());
    const errCred = eventsCred.find((e) => e.type === 'run_error');
    expect(errCred).toBeDefined();
    expect(errCred?.code).toBe('MAGPIE_CREDENTIALS_IN_URL');
    expect(outboundUrls).toEqual([]);
  });

  it('throws MagpieCloudError in resolveModelDescriptor on invalidEndpoint instead of falling back to builtin catalog', async () => {
    const store = new OsmatHubStore();
    let fetchCalls = 0;
    const stubFetch: typeof fetch = (async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ data: [] }), { status: 200, headers: JSON_HEADERS });
    }) as typeof fetch;

    await expect(
      resolveModelDescriptor({
        requestedModelId: 'anthropic/claude-sonnet-4-6',
        store,
        upstreamBaseUrl: 'http://127.0.0.1:3430',
        upstreamApiKey: API_KEY,
        probeLiveMagpie: true,
        fetchImpl: stubFetch,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(MagpieCloudError);
      expect((err as MagpieCloudError).errorCode).toBe('MAGPIE_CONTROL_PORT_FORBIDDEN');
      expect((err as MagpieCloudError).status).toBe(400);
      return true;
    });
    expect(fetchCalls).toBe(0);
  });

  it('redacts secrets in POST /v1/plugins/magpie/mcp/call HTTP 502 responses and magpie_mcp agent tool outputs', async () => {
    const dataDir = makeDir('osmat-mp-redact-data-');
    const wsDir = makeDir('osmat-mp-redact-ws-');
    const leaked = `upstream denied Bearer ${EXTRA_BEARER} key=${API_KEY} cf=${CF_SECRET} url=${CRED_URL}`;
    let mode: 'rpc-error' | 'is-error' = 'rpc-error';

    const stubFetch: typeof fetch = (async (_input, init) => {
      const { id } = JSON.parse(String(init?.body));
      if (mode === 'rpc-error') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            error: {
              code: -32001,
              message: leaked,
              data: { headers: { Authorization: `Bearer ${EXTRA_BEARER}`, 'CF-Access-Client-Secret': CF_SECRET }, rawKey: API_KEY, url: CRED_URL },
            },
          }),
          { status: 200, headers: JSON_HEADERS },
        );
      }
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: leaked }],
            details: [API_KEY, CF_SECRET, `Bearer ${EXTRA_BEARER}`, CRED_URL],
          },
        }),
        { status: 200, headers: JSON_HEADERS },
      );
    }) as typeof fetch;

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      autoStartRunner: false,
      skipAdbProbe: true,
      fetchImpl: stubFetch,
    });
    srv.magpieLifecycle.install();
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const cfgRes = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        enabled: true,
        reusePrimaryEndpoint: false,
        baseUrl: 'https://magpie.example.com:3425',
        apiKey: API_KEY,
        cfClientId: 'cf-client-id',
        cfClientSecret: CF_SECRET,
        enabledMcpServers: ['docs'],
      }),
    });
    expect(cfgRes.status).toBe(200);

    // 1. JSON-RPC error -> HTTP 502 with redacted raw
    mode = 'rpc-error';
    const rpcRes = await fetch(`${url}/v1/plugins/magpie/mcp/call`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ server: 'docs', tool: 'search', arguments: { q: 'x' } }),
    });
    expect(rpcRes.status).toBe(502);
    const rpcBodyText = await rpcRes.text();
    assertNoSecrets(rpcBodyText);
    const rpcBody = JSON.parse(rpcBodyText) as { ok: boolean; raw?: { error?: { code?: number } } };
    expect(rpcBody.ok).toBe(false);
    expect(rpcBody.raw?.error?.code).toBe(-32001);

    // 2. isError === true -> HTTP 502 with redacted raw
    mode = 'is-error';
    const isErrRes = await fetch(`${url}/v1/plugins/magpie/mcp/call`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ server: 'docs', tool: 'search', arguments: { q: 'x' } }),
    });
    expect(isErrRes.status).toBe(502);
    const isErrBodyText = await isErrRes.text();
    assertNoSecrets(isErrBodyText);
    const isErrBody = JSON.parse(isErrBodyText) as { ok: boolean; raw?: { isError?: boolean } };
    expect(isErrBody.ok).toBe(false);
    expect(isErrBody.raw?.isError).toBe(true);

    // 3. magpie_mcp agent runtime tool output also contains zero plaintext secrets
    const mpStore = new MagpiePluginStore({ dataDir, productStore: srv.productStore });
    const runtime = createMagpieMcpToolRuntime(mpStore, stubFetch);
    expect(runtime).not.toBeNull();
    const toolOut = await runtime!.execute({ name: 'magpie_mcp', input: { server: 'docs', tool: 'search', arguments: { q: 'x' } } });
    expect(toolOut).not.toBeNull();
    expect(toolOut!.ok).toBe(false);
    expect(toolOut!.isError).toBe(true);
    assertNoSecrets(toolOut!.content);
  });

  it('enforces mid-run plugin disable, server allowlist removal, baseUrl clear, and apiKey revocation on magpie_mcp calls', async () => {
    const dataDir = makeDir('osmat-mp-live-data-');
    const wsDir = makeDir('osmat-mp-live-ws-');
    const seenAuthHeaders: Array<string | null> = [];

    const stubFetch: typeof fetch = (async (_input, init) => {
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      seenAuthHeaders.push(hdrs.Authorization ?? null);
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: JSON.parse(String(init?.body)).id,
          result: { content: [{ type: 'text', text: 'ok-result' }] },
        }),
        { status: 200, headers: JSON_HEADERS },
      );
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

    const mpStore = new MagpiePluginStore({ dataDir, productStore: srv.productStore });
    mpStore.updateConfig({
      enabled: true,
      reusePrimaryEndpoint: false,
      baseUrl: 'https://magpie.example.com:3425',
      apiKey: API_KEY,
      enabledMcpServers: ['docs'],
    });

    const runtime = createMagpieMcpToolRuntime(mpStore, stubFetch);
    expect(runtime).not.toBeNull();

    // Baseline call succeeds with initial API key
    const r0 = await runtime!.execute({ name: 'magpie_mcp', input: { server: 'docs', tool: 'search' } });
    expect(r0?.ok).toBe(true);
    expect(seenAuthHeaders).toEqual([`Bearer ${API_KEY}`]);

    // 1. Mid-run API key revocation: must never send the revoked Bearer key
    mpStore.updateConfig({ clearApiKey: true });
    seenAuthHeaders.length = 0;
    const rRevoked = await runtime!.execute({ name: 'magpie_mcp', input: { server: 'docs', tool: 'search' } });
    expect(rRevoked?.ok).toBe(true);
    expect(seenAuthHeaders).toEqual([null]);

    // 2. Mid-run server allowlist removal: zero outbound fetch calls
    mpStore.updateConfig({ enabledMcpServers: [] });
    seenAuthHeaders.length = 0;
    const rRemoved = await runtime!.execute({ name: 'magpie_mcp', input: { server: 'docs', tool: 'search' } });
    expect(rRemoved?.ok).toBe(false);
    expect(rRemoved?.isError).toBe(true);
    expect(rRemoved?.content).toContain('MAGPIE_MCP_SERVER_NOT_ENABLED');
    expect(seenAuthHeaders).toEqual([]);

    // 3. Mid-run baseUrl clear (while plugin and server are enabled): zero outbound fetch calls
    mpStore.updateConfig({ enabledMcpServers: ['docs'], baseUrl: '' });
    seenAuthHeaders.length = 0;
    const rEmptyUrl = await runtime!.execute({ name: 'magpie_mcp', input: { server: 'docs', tool: 'search' } });
    expect(rEmptyUrl?.ok).toBe(false);
    expect(rEmptyUrl?.isError).toBe(true);
    expect(rEmptyUrl?.content).toContain('MAGPIE_NOT_CONFIGURED');
    expect(seenAuthHeaders).toEqual([]);

    // 4. Mid-run plugin disable: zero outbound fetch calls
    mpStore.updateConfig({ enabled: false, baseUrl: 'https://magpie.example.com:3425' });
    seenAuthHeaders.length = 0;
    const rDisabled = await runtime!.execute({ name: 'magpie_mcp', input: { server: 'docs', tool: 'search' } });
    expect(rDisabled?.ok).toBe(false);
    expect(rDisabled?.isError).toBe(true);
    expect(rDisabled?.content).toContain('MAGPIE_PLUGIN_DISABLED');
    expect(seenAuthHeaders).toEqual([]);
  });
});

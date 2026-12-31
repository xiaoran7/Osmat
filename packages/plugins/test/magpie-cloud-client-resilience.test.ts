/**
 * Regression tests for MagpieCloudClient secret redaction and AbortSignal propagation.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import {
  MagpieCloudClient,
  MagpieCloudError,
  redactSecretsInErrorText,
  redactSecretsInValue,
} from '../src/index.js';

const API_KEY = 'sk_magpie_live_secret_987654321';
const CF_SECRET = 'cf_access_secret_abcdef123456';
const EXTRA_BEARER = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig';
const CRED_URL = 'https://admin:super_secret_pw@gateway.example.com/v1/magpie/usage?token=tok_query_12345';

function assertNoSecretsLeaked(text: string): void {
  expect(text).not.toContain(API_KEY);
  expect(text).not.toContain(CF_SECRET);
  expect(text).not.toContain(EXTRA_BEARER);
  expect(text).not.toContain('admin:super_secret_pw');
  expect(text).not.toContain('tok_query_12345');
}

describe('@osmat/plugins MagpieCloudClient secret redaction & abort resilience', () => {
  it('redactSecretsInErrorText scrubs URL credentials, Bearer tokens, and multi-secret lists (longest-first)', () => {
    const raw = `Auth failed for Bearer ${EXTRA_BEARER} at ${CRED_URL} with key=${API_KEY} and cf=${CF_SECRET}`;
    const redacted = redactSecretsInErrorText(raw, [API_KEY, CF_SECRET, 'short', '  ', null, undefined]);
    assertNoSecretsLeaked(redacted);
    expect(redacted).toContain('Bearer ***');
    expect(redacted).toContain('https://***@gateway.example.com');
    expect(redacted).toContain('token=***');

    // Longer secret containing shorter secret is fully scrubbed without leaving tail fragments
    const overlapping = redactSecretsInErrorText('leak: secret_prefix_extended_tail', [
      'secret_prefix',
      'secret_prefix_extended_tail',
    ]);
    expect(overlapping).toBe('leak: ***');
  });

  it('redactSecretsInValue recursively redacts nested objects, arrays, keys, handles cycles, shared refs, and enforces maxDepth', () => {
    const shared = { auth: `Bearer ${EXTRA_BEARER}`, url: CRED_URL };
    const cyclic: Record<string, unknown> = {
      apiKey: API_KEY,
      nested: [CF_SECRET, { deep: `leak ${API_KEY}` }],
      sharedA: shared,
      sharedB: shared,
      [`key_${API_KEY}`]: `val_${CF_SECRET}`,
      count: 42,
      ok: false,
      empty: null,
    };
    cyclic.self = cyclic;

    const redacted = redactSecretsInValue(cyclic, [API_KEY, CF_SECRET], 4) as Record<string, unknown>;
    const serialized = JSON.stringify(redacted);
    assertNoSecretsLeaked(serialized);
    expect(redacted.self).toBe('[Circular]');
    expect(redacted.count).toBe(42);
    expect(redacted.ok).toBe(false);
    expect(redacted.empty).toBeNull();
    expect(redacted.sharedA).toEqual({ auth: 'Bearer ***', url: 'https://***@gateway.example.com/v1/magpie/usage?token=***' });
    expect(redacted.sharedB).toEqual(redacted.sharedA);
    expect(redacted['key_***']).toBe('val_***');

    // Depth bound truncates deeply nested containers without leaking strings at the boundary
    const deepObj = { l1: { l2: { leaf: API_KEY, l3: { tooDeep: CF_SECRET } } } };
    const bounded = redactSecretsInValue(deepObj, [API_KEY, CF_SECRET], 3) as {
      l1: { l2: { leaf: string; l3: unknown } };
    };
    expect(bounded.l1.l2.leaf).toBe('***');
    expect(bounded.l1.l2.l3).toBe('[Truncated]');
    assertNoSecretsLeaked(JSON.stringify(bounded));
  });

  it('redacts apiKey, cfClientSecret, Bearer tokens, and URL credentials on HTTP 401 and network errors', async () => {
    const leakedDetail = `Rejected Authorization: Bearer ${EXTRA_BEARER}, key=${API_KEY}, cf=${CF_SECRET}, url=${CRED_URL}`;

    const http401Client = new MagpieCloudClient({
      baseUrl: 'https://magpie.example.com:3425',
      apiKey: API_KEY,
      cfClientId: 'cf-client-id',
      cfClientSecret: CF_SECRET,
      maxRetries: 0,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            error: {
              code: `auth_failed_${API_KEY}`,
              message: leakedDetail,
            },
          }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        )) as typeof fetch,
    });

    await expect(http401Client.probeHello()).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(MagpieCloudError);
      const mErr = err as MagpieCloudError;
      expect(mErr.status).toBe(401);
      assertNoSecretsLeaked(mErr.message);
      assertNoSecretsLeaked(mErr.errorCode);
      expect(mErr.message).toContain('***');
      return true;
    });

    const netErrClient = new MagpieCloudClient({
      baseUrl: 'https://magpie.example.com:3425',
      apiKey: API_KEY,
      cfClientId: 'cf-client-id',
      cfClientSecret: CF_SECRET,
      maxRetries: 0,
      fetchImpl: (async () => {
        throw new Error(`connect ECONNREFUSED ${CRED_URL} Bearer ${EXTRA_BEARER} ${API_KEY} ${CF_SECRET}`);
      }) as typeof fetch,
    });

    await expect(netErrClient.probeHello()).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(MagpieCloudError);
      const mErr = err as MagpieCloudError;
      expect(mErr.errorCode).toBe('MAGPIE_GATEWAY_UNREACHABLE');
      assertNoSecretsLeaked(mErr.message);
      return true;
    });
  });

  it.each([
    { id: 'other-request', result: { tools: [{ name: 'other' }] } },
    { id: 0, error: { code: -32000, message: 'other request failed' } },
  ])('rejects MCP JSON replies with a mismatched ID ($id)', async (reply) => {
    const client = new MagpieCloudClient({
      baseUrl: 'https://magpie.example.com:3425',
      fetchImpl: async () => Response.json({ jsonrpc: '2.0', ...reply }),
    });
    const invalid = { status: 502, errorCode: 'MAGPIE_INVALID_RESPONSE' };
    await expect(client.listMcpTools('docs')).rejects.toMatchObject(invalid);
    await expect(client.callMcpTool('docs', 'search', {})).rejects.toMatchObject(invalid);
  });

  it.each([null, undefined])('accepts MCP JSON replies with ID %s', async (id) => {
    const client = new MagpieCloudClient({
      baseUrl: 'https://magpie.example.com:3425',
      fetchImpl: async () => Response.json({ jsonrpc: '2.0', id, result: { tools: [{ name: 'search' }] } }),
    });
    await expect(client.listMcpTools('docs')).resolves.toMatchObject({ ok: true, tools: [{ name: 'search' }] });
  });

  it('redacts secrets in listMcpTools, callMcpTool (JSON-RPC error & isError content), and fetchDashboardSnapshot error summary', async () => {
    const leaked = `upstream refused ${API_KEY} / ${CF_SECRET} / Bearer ${EXTRA_BEARER} / ${CRED_URL}`;

    const mcpRpcErrClient = new MagpieCloudClient({
      baseUrl: 'https://magpie.example.com:3425',
      apiKey: API_KEY,
      cfClientId: 'cf-client-id',
      cfClientSecret: CF_SECRET,
      maxRetries: 0,
      fetchImpl: (async (_input, init) =>
        new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: JSON.parse(String(init?.body)).id,
            error: { code: -32001, message: leaked },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )) as typeof fetch,
    });

    const listRes = await mcpRpcErrClient.listMcpTools('docs');
    expect(listRes.ok).toBe(false);
    expect(listRes.error).toBeDefined();
    assertNoSecretsLeaked(listRes.error!);

    const callRpcErrRes = await mcpRpcErrClient.callMcpTool('docs', 'search', { q: 'test' });
    expect(callRpcErrRes.ok).toBe(false);
    expect(callRpcErrRes.error).toBeDefined();
    assertNoSecretsLeaked(callRpcErrRes.error!);
    expect(callRpcErrRes.raw).toBeDefined();
    assertNoSecretsLeaked(JSON.stringify(callRpcErrRes.raw));
    expect((callRpcErrRes.raw as { error?: { code?: number } }).error?.code).toBe(-32001);

    const mcpIsErrorClient = new MagpieCloudClient({
      baseUrl: 'https://magpie.example.com:3425',
      apiKey: API_KEY,
      cfClientId: 'cf-client-id',
      cfClientSecret: CF_SECRET,
      maxRetries: 0,
      fetchImpl: (async (_input, init) =>
        new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: JSON.parse(String(init?.body)).id,
            result: {
              isError: true,
              content: [{ type: 'text', text: leaked }],
              meta: { headers: [`Bearer ${EXTRA_BEARER}`, CF_SECRET], endpoint: CRED_URL },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )) as typeof fetch,
    });

    const callIsErrorRes = await mcpIsErrorClient.callMcpTool('docs', 'search', { q: 'test' });
    expect(callIsErrorRes.ok).toBe(false);
    assertNoSecretsLeaked(callIsErrorRes.contentText);
    assertNoSecretsLeaked(callIsErrorRes.error ?? '');
    expect(callIsErrorRes.raw).toBeDefined();
    assertNoSecretsLeaked(JSON.stringify(callIsErrorRes.raw));
    expect((callIsErrorRes.raw as { isError?: boolean }).isError).toBe(true);

    const downDashClient = new MagpieCloudClient({
      baseUrl: 'https://magpie.example.com:3425',
      apiKey: API_KEY,
      cfClientId: 'cf-client-id',
      cfClientSecret: CF_SECRET,
      maxRetries: 0,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({ error: { code: 'unauthorized', message: leaked } }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        )) as typeof fetch,
    });

    const downDash = await downDashClient.fetchDashboardSnapshot('24h');
    expect(downDash.ok).toBe(false);
    expect(downDash.error).toBeDefined();
    assertNoSecretsLeaked(downDash.error!);
  });

  it('rejects fetchDashboardSnapshot with MAGPIE_REQUEST_ABORTED on pre-aborted, mid-flight aborted, and late-aborted signals', async () => {
    // 1. Pre-aborted signal fails fast with zero network calls
    let preAbortCalls = 0;
    const preAbortClient = new MagpieCloudClient({
      baseUrl: 'http://127.0.0.1:3425',
      maxRetries: 0,
      fetchImpl: (async () => {
        preAbortCalls += 1;
        return new Response(JSON.stringify({ service: 'magpie' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
    });
    const preCtrl = new AbortController();
    preCtrl.abort(new DOMException('cancelled', 'AbortError'));
    await expect(preAbortClient.fetchDashboardSnapshot('24h', preCtrl.signal)).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(MagpieCloudError);
      expect((err as MagpieCloudError).errorCode).toBe('MAGPIE_REQUEST_ABORTED');
      return true;
    });
    expect(preAbortCalls).toBe(0);

    // 2. Mid-flight abort after /api/hello succeeds must reject instead of resolving ok: true partial snapshot
    const midCtrl = new AbortController();
    const midAbortClient = new MagpieCloudClient({
      baseUrl: 'http://127.0.0.1:3425',
      maxRetries: 0,
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/api/hello')) {
          midCtrl.abort(new DOMException('switched timeframe', 'AbortError'));
          return new Response(JSON.stringify({ service: 'magpie', version: '2.10.9' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return await new Promise<Response>((_resolve, reject) => {
          const onAbort = () => reject(new DOMException('aborted', 'AbortError'));
          if (init?.signal?.aborted) {
            onAbort();
            return;
          }
          init?.signal?.addEventListener('abort', onAbort, { once: true });
        });
      }) as typeof fetch,
    });

    await expect(midAbortClient.fetchDashboardSnapshot('24h', midCtrl.signal)).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(MagpieCloudError);
      expect((err as MagpieCloudError).errorCode).toBe('MAGPIE_REQUEST_ABORTED');
      return true;
    });

    // 3. Late abort where all fetches resolve before noticing abort still rejects after Promise.all
    const lateCtrl = new AbortController();
    const lateAbortClient = new MagpieCloudClient({
      baseUrl: 'http://127.0.0.1:3425',
      maxRetries: 0,
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/v1/magpie/mcp')) {
          lateCtrl.abort();
        }
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
    });

    await expect(lateAbortClient.fetchDashboardSnapshot('24h', lateCtrl.signal)).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(MagpieCloudError);
      expect((err as MagpieCloudError).errorCode).toBe('MAGPIE_REQUEST_ABORTED');
      return true;
    });
  });
});

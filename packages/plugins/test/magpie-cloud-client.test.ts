/**
 * Unit tests for Isomorphic Cloud-Only Read-Only Magpie `:3425` Plugin Client.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import { OSMAT_FRESH_SOCKET_SYMBOL } from '../src/http-resilience.js';
import { MagpieCloudClient, MagpieCloudError, validateMagpieEndpoint } from '../src/magpie-cloud-client.js';
import { asNum, normalizeQuotaWindow, summarizeUsageWindowFromSeries } from '../src/magpie-cloud-normalizers.js';

describe('@osmat/plugins MagpieCloudClient (cloud-only read-only :3425)', () => {
  it('enforces HTTPS on public hosts & CF Access while allowing Tailnet/LAN/Loopback HTTP', () => {
    expect(validateMagpieEndpoint('https://api.example.com/v1')).toEqual({
      ok: true,
      normalizedBaseUrl: 'https://api.example.com',
      isHttps: true,
    });
    expect(validateMagpieEndpoint('http://100.64.0.42:3425/').ok).toBe(true);
    expect(validateMagpieEndpoint('http://127.0.0.1:3425').ok).toBe(true);
    expect(validateMagpieEndpoint('http://192.168.1.50:3425').ok).toBe(true);

    const publicHttp = validateMagpieEndpoint('http://api.example.com:3425');
    expect(publicHttp.ok).toBe(false);
    if (!publicHttp.ok) expect(publicHttp.code).toBe('MAGPIE_HTTPS_REQUIRED');

    const cfHttp = validateMagpieEndpoint('http://100.64.0.42:3425', true);
    expect(cfHttp.ok).toBe(false);
    if (!cfHttp.ok) expect(cfHttp.code).toBe('MAGPIE_CF_REQUIRES_HTTPS');

    const credsInUrl = validateMagpieEndpoint('https://user:pass@api.example.com');
    expect(credsInUrl.ok).toBe(false);

    // P0 redline: Magpie control-plane port :3430 is strictly forbidden
    const port3430 = validateMagpieEndpoint('http://127.0.0.1:3430');
    expect(port3430.ok).toBe(false);
    if (!port3430.ok) expect(port3430.code).toBe('MAGPIE_CONTROL_PORT_FORBIDDEN');
  });

  it('sends X-Magpie-Prices & X-Magpie-Drawers headers and never truncates models at 24', async () => {
    let seenHeaders: Record<string, string> = {};
    const rawModels = Array.from({ length: 40 }, (_, i) => ({
      id: `openai/model-${i + 1}`,
      display_name: `Model ${i + 1}`,
      owned_by: 'openai',
      reasoning: true,
      magpie_price: { input: 2, output: 8 },
    }));

    const mockFetch: typeof fetch = (async (_input, init) => {
      seenHeaders = (init?.headers ?? {}) as Record<string, string>;
      return new Response(JSON.stringify({ data: rawModels }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const client = new MagpieCloudClient({
      baseUrl: 'https://api.example.com',
      apiKey: 'mp-test-key',
      cfClientId: 'cf-id',
      cfClientSecret: 'cf-secret',
      fetchImpl: mockFetch,
    });
    const models = await client.listModels();
    expect(models.length).toBe(40);
    expect(seenHeaders['X-Magpie-Prices']).toBe('1');
    expect(seenHeaders['X-Magpie-Drawers']).toBe('1');
    expect(seenHeaders.Authorization).toBe('Bearer mp-test-key');
    expect(seenHeaders['CF-Access-Client-Id']).toBe('cf-id');
    expect(seenHeaders['CF-Access-Client-Secret']).toBe('cf-secret');
  });

  it('detects 403 gateway_key_held and degrades dashboard snapshot cleanly without throwing', async () => {
    const mockFetch: typeof fetch = (async (input) => {
      const url = String(input);
      if (url.endsWith('/api/hello')) {
        return new Response(JSON.stringify({ service: 'magpie', version: '0.1.5568' }), { status: 200 });
      }
      if (url.endsWith('/v1/magpie/limit')) {
        return new Response(JSON.stringify({ full: false, held: true, daily_budget_usd: 5, daily_spent_usd: 1.25 }), { status: 200 });
      }
      if (url.includes('/v1/magpie/usage/requests')) {
        return new Response(JSON.stringify({ requests: [{ id: 'r1', model: 'anthropic/claude-sonnet-4-6', input_tokens: 100, output_tokens: 50, cost_usd: 0.01 }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: { code: 'gateway_key_held', message: 'Key is held' } }), { status: 403 });
    }) as typeof fetch;

    const client = new MagpieCloudClient({ baseUrl: 'https://api.example.com', apiKey: 'held-key', fetchImpl: mockFetch });
    await expect(client.getQuotaCards()).rejects.toBeInstanceOf(MagpieCloudError);

    const dash = await client.fetchDashboardSnapshot('24h');
    expect(dash.ok).toBe(true);
    expect(dash.heldKeyMode).toBe(true);
    expect(dash.hello?.version).toBe('0.1.5568');
    expect(dash.limit?.full).toBe(false);
    expect(dash.recentRequests?.length).toBe(1);
    expect(dash.degradedEndpoints).toContain('quotas');
  });

  it('invokes Magpie Streamable HTTP MCP JSON-RPC tools/list and tools/call and blocks 3xx redirects', async () => {
    let seenRedirect: RequestRedirect | undefined;
    const mockFetch: typeof fetch = (async (_input, init) => {
      seenRedirect = init?.redirect;
      const bodyStr = String(init?.body ?? '');
      if (bodyStr.includes('"tools/list"')) {
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: '1', result: { tools: [{ name: 'web_search', description: 'Search web' }] } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        'event: message\ndata: {"jsonrpc":"2.0","id":"1","result":{"content":[{"type":"text","text":"Search result OK"}]}}\n\n',
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );
    }) as typeof fetch;

    const client = new MagpieCloudClient({ baseUrl: 'http://100.64.0.42:3425', apiKey: 'k', fetchImpl: mockFetch });
    const listed = await client.listMcpTools('web-search');
    expect(listed.ok).toBe(true);
    expect(listed.tools.map((t) => t.name)).toEqual(['web_search']);
    expect(seenRedirect).toBe('manual');

    const res = await client.callMcpTool('web-search', 'search', { query: 'osmat' });
    expect(res.ok).toBe(true);
    expect(res.contentText).toBe('Search result OK');

    // 3xx redirects must be strictly rejected to prevent SSRF / header leakage
    const redirectFetch: typeof fetch = (async () =>
      new Response(null, { status: 302, headers: { Location: 'http://169.254.169.254/latest' } })) as typeof fetch;
    const redirClient = new MagpieCloudClient({ baseUrl: 'https://api.example.com', apiKey: 'k', fetchImpl: redirectFetch });
    await expect(redirClient.probeHello()).rejects.toMatchObject({ status: 502, errorCode: 'MAGPIE_REDIRECT_BLOCKED' });

    // MCP SSE result with isError=true must surface error even when followed by notification frames
    const errMcpClient = new MagpieCloudClient({
      baseUrl: 'http://127.0.0.1:3425',
      fetchImpl: (async (_url, init) => {
        const reqBody = JSON.parse(String(init?.body ?? '{}')) as { id: string };
        const sse = [
          `data: ${JSON.stringify({ jsonrpc: '2.0', id: reqBody.id, result: { isError: true, content: [{ type: 'text', text: 'Upstream tool crashed' }] } })}`,
          `data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info' } })}`,
          '',
        ].join('\n');
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }) as typeof fetch,
    });
    const mcpErrRes = await errMcpClient.callMcpTool('demo', 'run_query', {});
    expect(mcpErrRes.ok).toBe(false);
    expect(mcpErrRes.error).toContain('Upstream tool crashed');
  });

  it('normalizes Magpie v0.1.5819 quota cards (percentage used windows, user/alias, balance, and agy-cli not-read-yet)', async () => {
    const mockFetch: typeof fetch = (async () =>
      new Response(
        JSON.stringify({
          object: 'list',
          data: [
            {
              provider: 'agy-cli',
              name: 'Antigravity (local agy CLI)',
              user: 'dev@example.com',
              windows: [],
              error: 'not read yet: magpie reads allowances only when you ask (for agy-cli, refresh the account)',
              kind: 'subscription',
            },
            {
              provider: 'cloud/codex',
              name: 'ChatGPT · Remote magpie',
              plan: 'team',
              user: 'codex-user@example.com · Team',
              windows: [
                { name: '5 hours', used: 0, resetsAt: '2026-12-08T11:38:29Z', resetSecs: 18000 },
                { name: '7 days', used: 52, resetsAt: '2026-12-15T06:38:29Z', resetSecs: 604800 },
              ],
              kind: 'subscription',
              from: 'Remote magpie',
            },
            {
              provider: 'cloud/workbuddy',
              name: 'WorkBuddy · Remote magpie',
              user: '156****3228',
              windows: [
                { name: 'Credits', used: 0, display: '0 / 500', limit: 500, aside: true },
                { name: 'Total credits', used: 13.04, display: '494.21 / 3789', amount: 494.21, limit: 3789 },
              ],
              kind: 'subscription',
            },
            {
              provider: 'cloud/deepseek',
              name: 'DeepSeek · Remote magpie',
              windows: [],
              balance: '¥5.80',
              kind: 'balance',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as typeof fetch;

    const client = new MagpieCloudClient({ baseUrl: 'http://127.0.0.1:3425', fetchImpl: mockFetch });
    const res = await client.getQuotaCards();
    expect(res.cards.length).toBe(4);

    const [agy, codex, wb, ds] = res.cards;
    expect(agy?.account).toBe('dev@example.com');
    expect(agy?.notReadYet).toBe(true);

    expect(codex?.account).toBe('codex-user@example.com · Team');
    expect(codex?.remainingPct).toBe(100);
    expect(codex?.windows[0]?.remainingPct).toBe(100);
    expect(codex?.windows[1]?.remainingPct).toBe(48);

    expect(wb?.remainingPct).toBeCloseTo(86.96, 2);
    expect(wb?.windows[1]?.display).toBe('494.21 / 3789');

    expect(ds?.balance).toBe('¥5.80');
    expect(ds?.kind).toBe('balance');
  });

  it('retries idempotent GETs on transient socket drops/503 with fresh-socket tag, never retries POST/401/TLS cert, and surfaces nested err.cause', async () => {
    let getAttempts = 0;
    let sawFreshTagOnRetry = false;
    const retryFetch: typeof fetch = (async (_input, init) => {
      getAttempts += 1;
      if (getAttempts === 1) {
        throw Object.assign(new TypeError('fetch failed'), {
          cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
        });
      }
      sawFreshTagOnRetry = Boolean((init as Record<symbol, unknown> | undefined)?.[OSMAT_FRESH_SOCKET_SYMBOL]);
      return new Response(JSON.stringify({ service: 'magpie', version: '0.2.0' }), { status: 200 });
    }) as typeof fetch;

    const client = new MagpieCloudClient({
      baseUrl: 'https://api.example.com',
      maxRetries: 1,
      retryBaseDelayMs: 5,
      fetchImpl: retryFetch,
    });
    const hello = await client.probeHello();
    expect(hello.version).toBe('0.2.0');
    expect(getAttempts).toBe(2);
    expect(sawFreshTagOnRetry).toBe(true);

    // POST mutations and non-retryable TLS cert errors must never retry; nested causeCode & sanitized URL must surface
    let postAttempts = 0;
    const postErrClient = new MagpieCloudClient({
      baseUrl: 'https://api.example.com',
      maxRetries: 2,
      retryBaseDelayMs: 5,
      fetchImpl: (async () => {
        postAttempts += 1;
        throw Object.assign(new TypeError('fetch failed'), {
          cause: Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' }),
        });
      }) as typeof fetch,
    });
    await expect(postErrClient.refreshQuotas()).rejects.toMatchObject({
      status: 502,
      errorCode: 'MAGPIE_GATEWAY_UNREACHABLE',
      causeCode: 'CERT_HAS_EXPIRED',
    });
    expect(postAttempts).toBe(1);

    let tlsGetAttempts = 0;
    const tlsClient = new MagpieCloudClient({
      baseUrl: 'https://api.example.com',
      maxRetries: 2,
      retryBaseDelayMs: 5,
      fetchImpl: (async () => {
        tlsGetAttempts += 1;
        throw Object.assign(new TypeError('fetch failed'), {
          cause: Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' }),
        });
      }) as typeof fetch,
    });
    await expect(tlsClient.getSessionRoute('sess_secret_query')).rejects.toMatchObject({
      causeCode: 'CERT_HAS_EXPIRED',
    });
    expect(tlsGetAttempts).toBe(1);

    // Unreachable dashboard surfaces real failure cause instead of opaque message
    const downDash = await tlsClient.fetchDashboardSnapshot('24h');
    expect(downDash.ok).toBe(false);
    expect(downDash.error).toContain('CERT_HAS_EXPIRED');
    expect(downDash.error).not.toContain('?format=');
  });

  it('rejects HTTP 200 HTML/empty bodies and opaqueredirect, allows non-HTML plain text statusline, and validates MCP envelopes & timeoutMs', async () => {
    const htmlFetch: typeof fetch = (async () =>
      new Response('<!doctype html><html><body>Sign in</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      })) as typeof fetch;
    const htmlClient = new MagpieCloudClient({ baseUrl: 'http://127.0.0.1:3425', maxRetries: 0, fetchImpl: htmlFetch });
    await expect(htmlClient.probeHello()).rejects.toMatchObject({ status: 502, errorCode: 'MAGPIE_INVALID_RESPONSE' });
    await expect(htmlClient.getStatusline()).rejects.toMatchObject({ status: 502, errorCode: 'MAGPIE_INVALID_RESPONSE' });
    const htmlDash = await htmlClient.fetchDashboardSnapshot('24h');
    expect(htmlDash.ok).toBe(false);
    expect(htmlDash.degradedEndpoints).toEqual(expect.arrayContaining(['hello', 'statusline', 'quotas', 'usage']));

    const plainStatusClient = new MagpieCloudClient({
      baseUrl: 'http://127.0.0.1:3425',
      fetchImpl: (async () =>
        new Response('Magpie OK | $0.42 today', {
          status: 200,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        })) as typeof fetch,
    });
    const status = await plainStatusClient.getStatusline();
    expect(status.ok).toBe(true);
    expect(status.text).toBe('Magpie OK | $0.42 today');

    const opaqueClient = new MagpieCloudClient({
      baseUrl: 'http://127.0.0.1:3425',
      maxRetries: 0,
      fetchImpl: (async () =>
        ({
          type: 'opaqueredirect',
          status: 0,
          ok: false,
          headers: new Headers(),
          body: { cancel: async () => undefined },
          text: async () => '',
        }) as unknown as Response) as typeof fetch,
    });
    await expect(opaqueClient.probeHello()).rejects.toMatchObject({ status: 502, errorCode: 'MAGPIE_REDIRECT_BLOCKED' });

    // MCP must require JSON-RPC envelope (result or error) and honor this.timeoutMs
    const invalidMcpClient = new MagpieCloudClient({
      baseUrl: 'http://127.0.0.1:3425',
      timeoutMs: 60,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch,
    });
    await expect(invalidMcpClient.listMcpTools('demo')).rejects.toMatchObject({
      status: 502,
      errorCode: 'MAGPIE_INVALID_RESPONSE',
    });
    await expect(invalidMcpClient.callMcpTool('demo', 'ping', {})).rejects.toMatchObject({
      status: 502,
      errorCode: 'MAGPIE_INVALID_RESPONSE',
    });

    const slowMcpClient = new MagpieCloudClient({
      baseUrl: 'http://127.0.0.1:3425',
      timeoutMs: 40,
      maxRetries: 0,
      fetchImpl: (async (_url, init) =>
        await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new DOMException('Timed out', 'TimeoutError')));
        })) as typeof fetch,
    });
    await expect(slowMcpClient.callMcpTool('demo', 'slow_tool', {})).rejects.toMatchObject({
      status: 502,
      errorCode: 'MAGPIE_GATEWAY_UNREACHABLE',
    });
  });

  it('retries GET res.text() transient socket drops, wraps body read errors, and honors external AbortSignal', async () => {
    let attempts = 0;
    const bodyRetryClient = new MagpieCloudClient({
      baseUrl: 'http://127.0.0.1:3425',
      maxRetries: 1,
      retryBaseDelayMs: 5,
      fetchImpl: (async () => {
        attempts += 1;
        if (attempts === 1) {
          return {
            type: 'basic',
            status: 200,
            ok: true,
            headers: new Headers({ 'Content-Type': 'application/json' }),
            text: async () => {
              throw Object.assign(new TypeError('terminated'), {
                cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
              });
            },
          } as unknown as Response;
        }
        return new Response(JSON.stringify({ service: 'magpie', version: '0.2.1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
    });
    const hello = await bodyRetryClient.probeHello();
    expect(hello.version).toBe('0.2.1');
    expect(attempts).toBe(2);

    const ac = new AbortController();
    ac.abort(new DOMException('Caller cancelled', 'AbortError'));
    let fetchCalled = false;
    const abortClient = new MagpieCloudClient({
      baseUrl: 'http://127.0.0.1:3425',
      fetchImpl: (async () => {
        fetchCalled = true;
        return new Response('{}', { status: 200 });
      }) as typeof fetch,
    });
    await expect(abortClient.probeHello(ac.signal)).rejects.toMatchObject({
      status: 502,
      errorCode: 'MAGPIE_GATEWAY_UNREACHABLE',
    });
    expect(fetchCalled).toBe(false);
  });

  it('normalizes empty strings, raw count quota windows, and stale 24h/7d usage windows truthfully', async () => {
    expect(asNum('', 42)).toBe(42);
    expect(asNum('   ', 42)).toBe(42);
    expect(asNum('0', 42)).toBe(0);

    const countWin = normalizeQuotaWindow({ used: 100, limit: 500, resets_at: '2026-12-23T00:00:00Z' });
    expect(countWin.usedPct).toBe(20);
    expect(countWin.remainingPct).toBe(80);

    const oldIso = new Date(Date.now() - 15 * 86400_000).toISOString();
    const stalePayload = {
      series: [{ time: oldIso, calls: 25, input: 5000, output: 2000, cost: 1.75 }],
      by_account: [{ account: 'acc-30d', requests: 25, cost_usd: 1.75 }],
    };
    const agg24h = summarizeUsageWindowFromSeries(stalePayload, '24h');
    const agg7d = summarizeUsageWindowFromSeries(stalePayload, '7d');
    expect(agg24h).toMatchObject({ requests: 0, costUsd: 0, totalTokens: 0 });
    expect(agg7d).toMatchObject({ requests: 0, costUsd: 0, totalTokens: 0 });

    const usageClient = new MagpieCloudClient({
      baseUrl: 'http://127.0.0.1:3425',
      fetchImpl: (async () =>
        new Response(JSON.stringify(stalePayload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch,
    });
    const u24 = await usageClient.getUsage('24h');
    expect(u24.requests).toBe(0);
    expect(u24.costUsd).toBe(0);
    expect(u24.byAccount).toEqual([]);
  });
});

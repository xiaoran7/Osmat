/**
 * Browser-Local Direct Model Probe, Anthropic Header & Error URL Redaction Tests.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchProductBootstrap, probeDirectModelsIfConfigured } from '../src/state/productApiClient';
import { probeEndpointModels } from '../src/state/productConfigActions';
import { DEFAULT_PRODUCT_SETTINGS } from '../src/state/productSseClient';

describe('Browser-local direct model probe & Anthropic header isolation', () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as { window?: unknown }).window;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
    vi.restoreAllMocks();
  });

  function mockBrowserLocalWindow() {
    const storage = new Map<string, string>();
    (globalThis as { window?: unknown }).window = {
      location: {
        hostname: '127.0.0.1',
        port: '4390',
        protocol: 'http:',
        origin: 'http://127.0.0.1:4390',
        pathname: '/',
        search: '',
      },
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => storage.set(k, v),
        removeItem: (k: string) => storage.delete(k),
      },
    };
  }

  it('sends Anthropic headers only for Anthropic endpoints, redacts URL secrets in probe errors, and parses models[] in probeDirectModelsIfConfigured', async () => {
    mockBrowserLocalWindow();
    const requests: Array<{ url: string; headers: Record<string, string> }> = [];

    globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) {
        throw new Error('local hub offline');
      }
      const hdrs = new Headers(init?.headers);
      const flat: Record<string, string> = {};
      hdrs.forEach((v, k) => { flat[k] = v; });
      requests.push({ url, headers: flat });

      if (url === 'https://api.anthropic.com/v1/models') {
        return new Response(
          JSON.stringify({ models: [{ id: 'claude-sonnet-4-5', owned_by: 'anthropic' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://api.anthropic.com/openai/v1/models') {
        return new Response(
          JSON.stringify({ data: [{ id: 'claude-opus-4-5', owned_by: 'anthropic' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://models-array.example.com/v1/models') {
        return new Response(
          JSON.stringify({ models: [{ id: 'gpt-5.4', owned_by: 'openai' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          error: {
            message: 'upstream rejected https://alice:hunter2@proxy.example.com/v1/models?api_key=leaked-query-key-99',
          },
        }),
        { status: 401, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    await fetchProductBootstrap();
    requests.length = 0;

    // 1. probeEndpointModels sends x-api-key + anthropic-version for Anthropic API
    const anthProbe = await probeEndpointModels({
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant-test-key-001',
    });
    expect(anthProbe.ok).toBe(true);
    expect(anthProbe.models.map((m) => m.id)).toEqual(['claude-sonnet-4-5']);
    expect(requests[0]?.headers['x-api-key']).toBe('sk-ant-test-key-001');
    expect(requests[0]?.headers['anthropic-version']).toBe('2023-06-01');

    // 2. OpenAI-compatible /openai path stays CORS-safe without Anthropic headers
    const compatProbe = await probeEndpointModels({
      baseUrl: 'https://api.anthropic.com/openai/v1',
      apiKey: 'sk-ant-test-key-001',
    });
    expect(compatProbe.ok).toBe(true);
    expect(requests[1]?.headers['x-api-key']).toBeUndefined();
    expect(requests[1]?.headers['anthropic-version']).toBeUndefined();

    // 3. extractProbeErrorDetail redacts URL credentials and query keys
    const errProbe = await probeEndpointModels({
      baseUrl: 'https://bad-proxy.example.com/v1',
      apiKey: 'sk-other-key',
    });
    expect(errProbe.ok).toBe(false);
    expect(errProbe.error).not.toContain('hunter2');
    expect(errProbe.error).not.toContain('leaked-query-key-99');
    expect(errProbe.error).toContain('https://***@proxy.example.com/v1/models?api_key=***');

    // 4. probeDirectModelsIfConfigured sends Anthropic headers and parses { models: [...] }
    const directAnth = await probeDirectModelsIfConfigured(
      {
        ...DEFAULT_PRODUCT_SETTINGS,
        upstreamBaseUrl: 'https://api.anthropic.com',
        upstreamApiKey: 'sk-ant-direct-002',
      },
      null,
    );
    expect(directAnth.map((m) => m.id)).toEqual(['claude-sonnet-4-5']);
    expect(requests[3]?.headers['x-api-key']).toBe('sk-ant-direct-002');
    expect(requests[3]?.headers['anthropic-version']).toBe('2023-06-01');
    expect(requests[3]?.headers['x-magpie-prices']).toBeUndefined();

    // 5. probeDirectModelsIfConfigured keeps non-Anthropic endpoints free of Anthropic headers and parses models[]
    const directOther = await probeDirectModelsIfConfigured(
      {
        ...DEFAULT_PRODUCT_SETTINGS,
        upstreamBaseUrl: 'https://models-array.example.com/v1',
        upstreamApiKey: 'sk-openai-direct-003',
      },
      null,
    );
    expect(directOther.map((m) => m.id)).toEqual(['gpt-5.4']);
    expect(requests[4]?.headers['x-api-key']).toBeUndefined();
    expect(requests[4]?.headers['anthropic-version']).toBeUndefined();
    expect(requests[4]?.headers.authorization).toBe('Bearer sk-openai-direct-003');
  });
});

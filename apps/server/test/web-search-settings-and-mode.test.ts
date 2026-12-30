import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PublicWebSearchSettings, WireTurnRequest, WireTurnResult } from '@osmat/protocol';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { tryConfiguredWebSearchProviders } from '../src/web-search-providers.js';
import { executeSafeWebSearch } from '../src/ssrf-fetch.js';

const ENV_KEYS = ['OSMAT_SEARXNG_URL', 'BRAVE_SEARCH_API_KEY', 'TAVILY_API_KEY'] as const;
const jsonHeaders = { 'Content-Type': 'application/json' };

describe('@osmat/server — webSearch settings persistence, masking, providers, and stream mode', () => {
  const activeServers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];
  const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(async () => {
    while (activeServers.length > 0) await activeServers.pop()!.shutdown();
    while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  async function makeDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('persists webSearch settings across restarts, masks API keys in settings/bootstrap, supports clear flags, and validates searxngUrl', async () => {
    const dataDir = await makeDir('osmat-ws-data-');
    const workspaceDir = await makeDir('osmat-ws-dir-');

    const srv1 = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true });
    activeServers.push(srv1);
    const { url: url1 } = await srv1.start(0, '127.0.0.1');

    // Save SearXNG + Brave + Tavily via PATCH
    const patchRes = await fetch(`${url1}/v1/product/settings`, {
      method: 'PATCH',
      headers: jsonHeaders,
      body: JSON.stringify({
        webSearch: {
          defaultProvider: 'brave',
          searxngUrl: 'https://search.example.test/searxng/',
          braveApiKey: 'BSA-super-secret-brave-9876',
          tavilyApiKey: 'tvly-super-secret-tavily-5432',
          maxResults: 9,
        },
      }),
    });
    expect(patchRes.status).toBe(200);
    const patchJson = (await patchRes.json()) as { settings: { webSearch: PublicWebSearchSettings } };
    expect(patchJson.settings.webSearch.defaultProvider).toBe('brave');
    expect(patchJson.settings.webSearch.searxngUrl).toBe('https://search.example.test/searxng/');
    expect(patchJson.settings.webSearch.maxResults).toBe(9);
    expect(patchJson.settings.webSearch.hasBraveApiKey).toBe(true);
    expect(patchJson.settings.webSearch.hasTavilyApiKey).toBe(true);
    expect(patchJson.settings.webSearch.braveApiKey).toBe('');
    expect(patchJson.settings.webSearch.tavilyApiKey).toBe('');
    expect(patchJson.settings.webSearch.braveApiKeyMasked).toContain('9876');
    expect(patchJson.settings.webSearch.braveApiKeyMasked).not.toContain('super-secret');
    expect(patchJson.settings.webSearch.tavilyApiKeyMasked).toContain('5432');
    expect(patchJson.settings.webSearch.tavilyApiKeyMasked).not.toContain('super-secret');

    // Bootstrap must never expose raw API keys
    const bootText = await (await fetch(`${url1}/v1/product/bootstrap`)).text();
    expect(bootText).not.toContain('BSA-super-secret-brave-9876');
    expect(bootText).not.toContain('tvly-super-secret-tavily-5432');

    // Sending masked placeholders or empty strings via PUT must preserve saved keys
    const preserveRes = await fetch(`${url1}/v1/product/settings`, {
      method: 'PUT',
      headers: jsonHeaders,
      body: JSON.stringify({
        webSearch: {
          defaultProvider: 'tavily',
          braveApiKey: patchJson.settings.webSearch.braveApiKeyMasked,
          tavilyApiKey: '',
          maxResults: 8,
        },
      }),
    });
    expect(preserveRes.status).toBe(200);
    expect(srv1.productStore.getSettings().webSearch.braveApiKey).toBe('BSA-super-secret-brave-9876');
    expect(srv1.productStore.getSettings().webSearch.tavilyApiKey).toBe('tvly-super-secret-tavily-5432');

    // Invalid searxngUrl (embedded credentials, bad scheme, or reserved port 3430) must be rejected with 400
    for (const badUrl of [
      'http://user:pass@search.example.test',
      'ftp://search.example.test',
      'http://127.0.0.1:3430',
    ]) {
      const badRes = await fetch(`${url1}/v1/product/settings`, {
        method: 'PATCH',
        headers: jsonHeaders,
        body: JSON.stringify({ webSearch: { searxngUrl: badUrl } }),
      });
      expect(badRes.status).toBe(400);
    }

    // Clear Brave key explicitly
    const clearRes = await fetch(`${url1}/v1/product/settings`, {
      method: 'PATCH',
      headers: jsonHeaders,
      body: JSON.stringify({ webSearch: { clearBraveApiKey: true } }),
    });
    expect(clearRes.status).toBe(200);
    const clearJson = (await clearRes.json()) as { settings: { webSearch: PublicWebSearchSettings } };
    expect(clearJson.settings.webSearch.hasBraveApiKey).toBe(false);
    expect(clearJson.settings.webSearch.braveApiKeyMasked).toBe('');
    expect(clearJson.settings.webSearch.hasTavilyApiKey).toBe(true);

    // Restart server and verify SQLite persistence
    await srv1.shutdown();
    activeServers.pop();

    const srv2 = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true });
    activeServers.push(srv2);
    const { url: url2 } = await srv2.start(0, '127.0.0.1');

    const getRes = await fetch(`${url2}/v1/product/settings`);
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as { settings: { webSearch: PublicWebSearchSettings } };
    expect(getJson.settings.webSearch.defaultProvider).toBe('tavily');
    expect(getJson.settings.webSearch.searxngUrl).toBe('https://search.example.test/searxng/');
    expect(getJson.settings.webSearch.maxResults).toBe(8);
    expect(getJson.settings.webSearch.hasBraveApiKey).toBe(false);
    expect(getJson.settings.webSearch.hasTavilyApiKey).toBe(true);
    expect(srv2.productStore.getSettings().webSearch.tavilyApiKey).toBe('tvly-super-secret-tavily-5432');
  });

  it('prefers stored webSearch settings over process.env, respects defaultProvider, and fails clearly when credentials are missing', async () => {
    process.env.BRAVE_SEARCH_API_KEY = 'env-brave-key';
    process.env.TAVILY_API_KEY = 'env-tavily-key';
    process.env.OSMAT_SEARXNG_URL = 'https://env-searxng.example.test';

    const seenHeaders: Array<{ url: string; token: string | null; body?: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === 'string' ? init.body : undefined;
      seenHeaders.push({ url, token: headers.get('X-Subscription-Token'), body });
      if (url.includes('api.search.brave.com')) {
        return new Response(
          JSON.stringify({ web: { results: [{ title: 'Brave Result', url: 'https://brave.example.test', description: 'From Brave' }] } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('api.tavily.com')) {
        return new Response(
          JSON.stringify({ results: [{ title: 'Tavily Result', url: 'https://tavily.example.test', content: 'From Tavily' }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ results: [{ title: 'SearXNG Result', url: 'https://searxng.example.test', content: 'From SearXNG' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    // Stored Brave key takes precedence over process.env and defaultProvider='brave' is honored even when searxng env is set
    const braveRes = await tryConfiguredWebSearchProviders({
      query: 'osmat release',
      maxResults: 4,
      signal: AbortSignal.timeout(5_000),
      fetchImpl: mockFetch,
      webSearchConfig: {
        defaultProvider: 'brave',
        braveApiKey: 'stored-brave-key',
      },
    });
    expect(braveRes?.ok).toBe(true);
    expect(braveRes?.results[0]?.title).toBe('Brave Result');
    expect(seenHeaders[0]?.token).toBe('stored-brave-key');

    // Stored Tavily key takes precedence over process.env
    const tavilyRes = await tryConfiguredWebSearchProviders({
      query: 'osmat tavily',
      maxResults: 3,
      signal: AbortSignal.timeout(5_000),
      fetchImpl: mockFetch,
      webSearchConfig: {
        defaultProvider: 'tavily',
        tavilyApiKey: 'stored-tavily-key',
      },
    });
    expect(tavilyRes?.ok).toBe(true);
    expect(tavilyRes?.results[0]?.title).toBe('Tavily Result');
    expect(tavilyRes && seenHeaders[1]?.body).toContain('stored-tavily-key');

    // Explicit provider without stored key or env key fails clearly instead of returning fake results
    delete process.env.BRAVE_SEARCH_API_KEY;
    const missingRes = await executeSafeWebSearch({
      query: 'missing key check',
      fetchImpl: mockFetch,
      webSearchConfig: { defaultProvider: 'brave', braveApiKey: '' },
    });
    expect(missingRes.ok).toBe(false);
    expect(missingRes.results).toEqual([]);
    expect(missingRes.error).toContain('Brave Search');

    // Explicit duckduckgo bypasses configured API providers
    const ddgSkip = await tryConfiguredWebSearchProviders({
      query: 'ddg only',
      maxResults: 3,
      signal: AbortSignal.timeout(5_000),
      fetchImpl: mockFetch,
      webSearchConfig: {
        defaultProvider: 'duckduckgo',
        searxngUrl: 'https://stored-searxng.example.test',
        tavilyApiKey: 'stored-tavily-key',
      },
    });
    expect(ddgSkip).toBeNull();
  });

  it('threads webSearchMode (off / auto / on) from POST /v1/runs/stream to wire tool schemas and grounding context', async () => {
    const dataDir = await makeDir('osmat-ws-stream-data-');
    const workspaceDir = await makeDir('osmat-ws-stream-dir-');
    const capturedRequests: WireTurnRequest[] = [];

    const streamTurn = async (req: WireTurnRequest): Promise<WireTurnResult> => {
      capturedRequests.push(req);
      return {
        ok: true,
        protocolUsed: req.model.preferredWireApi,
        stopReason: 'end_turn',
        thinking: '',
        text: 'done',
        toolCalls: [],
        resolvedModel: req.model.id,
        resolvedProvider: req.model.provider,
        ttftMs: 1,
        usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir,
      skipAdbProbe: true,
      streamTurnOverride: streamTurn,
    });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // Create a session in pi-sovereign mode (tiered tools by default)
    const { session } = (await (await fetch(`${url}/v1/sessions`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ title: 'Web Search Stream Test', harnessMode: 'pi-sovereign' }),
    })).json()) as { session: { sessionId: string } };

    // 1. webSearchMode = 'off' -> web_search excluded
    const resOff = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        sessionId: session.sessionId,
        modelId: 'anthropic/claude-opus-4-6',
        prompt: 'What is the latest Node LTS?',
        harnessMode: 'pi-sovereign',
        webSearchMode: 'off',
      }),
    });
    expect(resOff.status).toBe(200);
    await resOff.text();
    const reqOff = capturedRequests[0]!;
    expect(reqOff.tools.some((t) => t.name === 'web_search')).toBe(false);

    // 2. webSearchMode = 'auto' -> web_search stays deferred on turn 1 in pi-sovereign
    const resAuto = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        sessionId: session.sessionId,
        modelId: 'anthropic/claude-opus-4-6',
        prompt: 'What is the latest Node LTS?',
        harnessMode: 'pi-sovereign',
        webSearchMode: 'auto',
      }),
    });
    expect(resAuto.status).toBe(200);
    await resAuto.text();
    const reqAuto = capturedRequests[1]!;
    expect(reqAuto.tools.some((t) => t.name === 'web_search')).toBe(false);

    // 3. webSearchMode = 'on' -> web_search promoted to turn-1 activeTools & grounding note present
    const resOn = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        sessionId: session.sessionId,
        modelId: 'anthropic/claude-opus-4-6',
        prompt: 'What is the latest Node LTS?',
        harnessMode: 'pi-sovereign',
        webSearchMode: 'on',
      }),
    });
    expect(resOn.status).toBe(200);
    await resOn.text();
    const reqOn = capturedRequests[2]!;
    expect(reqOn.tools.some((t) => t.name === 'web_search')).toBe(true);
    const lastUserMsg = [...reqOn.messages].reverse().find((m) => m.role === 'user');
    expect(lastUserMsg?.content).toContain('Web search is enabled for this turn');
  });
});

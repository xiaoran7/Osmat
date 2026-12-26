import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { tryConfiguredWebSearchProviders } from '../src/web-search-providers.js';

const ENV_KEYS = ['OSMAT_SEARXNG_URL', 'BRAVE_SEARCH_API_KEY', 'TAVILY_API_KEY'] as const;

describe('tryConfiguredWebSearchProviders SearXNG URL resolution', () => {
  const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  function createCapturingFetch(seenUrls: string[], expectedPathname?: string): typeof fetch {
    return async (input) => {
      const url = new URL(String(input));
      seenUrls.push(url.toString());
      if (expectedPathname && url.pathname !== expectedPathname) {
        return new Response('Not Found', { status: 404 });
      }
      return new Response(
        JSON.stringify({
          results: [{ title: 'Osmat Docs', url: 'https://docs.example.test', content: 'Adaptive Agent' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };
  }

  it.each([
    ['root origin without trailing slash', 'https://search.example.test', '/search'],
    ['root origin with trailing slash', 'https://search.example.test/', '/search'],
    ['root origin with multiple trailing slashes', 'https://search.example.test///', '/search'],
    ['single subpath without trailing slash', 'https://search.example.test/searxng', '/searxng/search'],
    ['single subpath with trailing slash', 'https://search.example.test/searxng/', '/searxng/search'],
    ['single subpath with multiple trailing slashes', 'https://search.example.test/searxng///', '/searxng/search'],
    ['nested subpath without trailing slash', 'https://search.example.test/tools/searxng', '/tools/searxng/search'],
    ['nested subpath with trailing slash', 'https://search.example.test/tools/searxng/', '/tools/searxng/search'],
    ['root URL already ending in /search', 'https://search.example.test/search', '/search'],
    ['root URL already ending in /search/', 'https://search.example.test/search/', '/search'],
    ['subpath URL already ending in /search', 'https://search.example.test/searxng/search', '/searxng/search'],
    ['subpath URL already ending in /search/', 'https://search.example.test/searxng/search/', '/searxng/search'],
    ['subpath segment ending in search without slash boundary', 'https://search.example.test/mysearch', '/mysearch/search'],
  ])('resolves %s to %s', async (_label, configuredUrl, expectedPathname) => {
    process.env.OSMAT_SEARXNG_URL = configuredUrl;
    const seenUrls: string[] = [];
    const res = await tryConfiguredWebSearchProviders({
      query: 'osmat',
      maxResults: 3,
      signal: AbortSignal.timeout(5_000),
      fetchImpl: createCapturingFetch(seenUrls, expectedPathname),
    });

    expect(res).toEqual({
      ok: true,
      query: 'osmat',
      results: [{ title: 'Osmat Docs', url: 'https://docs.example.test', snippet: 'Adaptive Agent' }],
    });
    expect(seenUrls).toHaveLength(1);
    const requested = new URL(seenUrls[0]!);
    expect(requested.origin).toBe('https://search.example.test');
    expect(requested.pathname).toBe(expectedPathname);
    expect(requested.searchParams.get('q')).toBe('osmat');
    expect(requested.searchParams.get('format')).toBe('json');
  });

  it('skips invalid OSMAT_SEARXNG_URL and falls back cleanly without throwing', async () => {
    process.env.OSMAT_SEARXNG_URL = 'https://[invalid';
    let called = false;
    const res = await tryConfiguredWebSearchProviders({
      query: 'osmat',
      maxResults: 3,
      signal: AbortSignal.timeout(5_000),
      fetchImpl: async () => {
        called = true;
        return new Response(null, { status: 500 });
      },
    });

    expect(res).toBeNull();
    expect(called).toBe(false);
  });
});

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { tryConfiguredWebSearchProviders } from '../src/web-search-providers.js';
import { parseDuckDuckGoHtmlResults } from '../src/ssrf-fetch.js';

const ENV_KEYS = ['OSMAT_SEARXNG_URL', 'BRAVE_SEARCH_API_KEY', 'TAVILY_API_KEY'] as const;

it('keeps DuckDuckGo snippets with the right result regardless of link attribute order', () => {
  const html = [
    '<a class="result__a" href="https://one.test/">One</a>',
    '<a href="https://two.test/" class="hit result__a">Two</a>',
    '<a class="result__snippet">Second only</a>',
    "<a href='https://three.test/' class='result__a'>Three</a>",
    "<span class='result__snippet'>Third only</span>",
  ].join('\n');
  expect(parseDuckDuckGoHtmlResults(html, 3)).toEqual([
    { title: 'One', url: 'https://one.test/', snippet: '' },
    { title: 'Two', url: 'https://two.test/', snippet: 'Second only' },
    { title: 'Three', url: 'https://three.test/', snippet: 'Third only' },
  ]);
});

describe('tryConfiguredWebSearchProviders', () => {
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

  it.each(ENV_KEYS)('skips individual null entries from %s without losing other results', async (key) => {
    process.env[key] = key === 'OSMAT_SEARXNG_URL' ? 'https://search.example.test' : 'test';
    const results = [{ title: 'One', url: 'https://one.test/' }, null, { title: 'Two', url: 'https://two.test/' }];
    const res = await tryConfiguredWebSearchProviders({
      query: 'osmat', maxResults: 2, signal: AbortSignal.timeout(5000),
      fetchImpl: async () => Response.json(key === 'BRAVE_SEARCH_API_KEY' ? { web: { results } } : { results }),
    });
    expect(res?.results.map(hit => hit.title)).toEqual(['One', 'Two']);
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

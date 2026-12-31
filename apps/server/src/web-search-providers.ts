/**
 * Optional multi-provider web search backends (`web-search-providers.ts`):
 * Supports configured SearXNG (`OSMAT_SEARXNG_URL`), Brave Search (`BRAVE_SEARCH_API_KEY`),
 * and Tavily (`TAVILY_API_KEY`) before falling back to DuckDuckGo HTML scraping.
 *
 * Author: Tanner
 */
import type { WebSearchHit, WebSearchResult, WebSearchSettings } from '@osmat/protocol';
import { createProxyAwareServerFetch } from './outbound-http.js';

function cleanSnippet(raw: unknown, maxLen: number): string {
  return String(raw ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function isValidHttpUrl(raw: unknown): raw is string {
  return typeof raw === 'string' && /^https?:\/\//i.test(raw.trim());
}

async function searchViaSearxng(
  baseUrl: string,
  query: string,
  maxResults: number,
  fetchFn: typeof fetch,
  signal: AbortSignal,
): Promise<WebSearchResult | null> {
  const endpoint = new URL(baseUrl.trim());
  const trimmedPath = endpoint.pathname.replace(/\/+$/, '');
  endpoint.pathname = trimmedPath.endsWith('/search') ? trimmedPath : `${trimmedPath}/search`;
  endpoint.searchParams.set('q', query);
  endpoint.searchParams.set('format', 'json');
  const res = await fetchFn(endpoint.toString(), {
    method: 'GET',
    headers: { accept: 'application/json' },
    redirect: 'manual',
    signal,
  });
  if (!res.ok) return null;
  const data = (await res.json().catch(() => null)) as { results?: Array<Record<string, unknown>> } | null;
  const raw = Array.isArray(data?.results) ? data.results : [];
  const results: WebSearchHit[] = [];
  for (const item of raw) {
    if (results.length >= maxResults) break;
    if (!isValidHttpUrl(item?.url)) continue;
    const title = cleanSnippet(item.title, 180);
    if (!title) continue;
    results.push({ title, url: item.url.trim(), snippet: cleanSnippet(item.content ?? item.snippet, 320) });
  }
  return results.length > 0 ? { ok: true, query, results } : null;
}

async function searchViaBrave(
  apiKey: string,
  query: string,
  maxResults: number,
  fetchFn: typeof fetch,
  signal: AbortSignal,
): Promise<WebSearchResult | null> {
  const endpoint = new URL('https://api.search.brave.com/res/v1/web/search');
  endpoint.searchParams.set('q', query);
  endpoint.searchParams.set('count', String(maxResults));
  const res = await fetchFn(endpoint.toString(), {
    method: 'GET',
    headers: { accept: 'application/json', 'x-subscription-token': apiKey },
    redirect: 'manual',
    signal,
  });
  if (!res.ok) return null;
  const data = (await res.json().catch(() => null)) as { web?: { results?: Array<Record<string, unknown>> } } | null;
  const raw = Array.isArray(data?.web?.results) ? data.web.results : [];
  const results: WebSearchHit[] = [];
  for (const item of raw) {
    if (results.length >= maxResults) break;
    if (!isValidHttpUrl(item?.url)) continue;
    const title = cleanSnippet(item.title, 180);
    if (!title) continue;
    results.push({ title, url: item.url.trim(), snippet: cleanSnippet(item.description, 320) });
  }
  return results.length > 0 ? { ok: true, query, results } : null;
}

async function searchViaTavily(
  apiKey: string,
  query: string,
  maxResults: number,
  fetchFn: typeof fetch,
  signal: AbortSignal,
): Promise<WebSearchResult | null> {
  const res = await fetchFn('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ api_key: apiKey, query, max_results: maxResults, search_depth: 'basic' }),
    redirect: 'manual',
    signal,
  });
  if (!res.ok) return null;
  const data = (await res.json().catch(() => null)) as { results?: Array<Record<string, unknown>> } | null;
  const raw = Array.isArray(data?.results) ? data.results : [];
  const results: WebSearchHit[] = [];
  for (const item of raw) {
    if (results.length >= maxResults) break;
    if (!isValidHttpUrl(item?.url)) continue;
    const title = cleanSnippet(item.title, 180);
    if (!title) continue;
    results.push({ title, url: item.url.trim(), snippet: cleanSnippet(item.content, 320) });
  }
  return results.length > 0 ? { ok: true, query, results } : null;
}

/**
 * Tries configured API-backed search engines (`searxng`, `brave`, `tavily`), preferring stored settings over `process.env`.
 * Respects `defaultProvider`:
 * - `'duckduckgo'`: returns `null` so the caller uses DuckDuckGo HTML directly.
 * - `'searxng' | 'brave' | 'tavily'`: requires credentials (stored or env) and returns an explicit error on missing credentials or failure.
 * - `'auto'` (default): tries `searxng` -> `brave` -> `tavily`, returning `null` to fall back to DuckDuckGo HTML if none succeed.
 */
export async function tryConfiguredWebSearchProviders(params: {
  query: string;
  maxResults: number;
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
  webSearchConfig?: Partial<WebSearchSettings>;
}): Promise<WebSearchResult | null> {
  const cfg = params.webSearchConfig;
  const provider = cfg?.defaultProvider ?? 'auto';
  if (provider === 'duckduckgo') return null;

  const searxngUrl = (cfg?.searxngUrl ?? '').trim() || (process.env.OSMAT_SEARXNG_URL ?? '').trim();
  const braveKey = (cfg?.braveApiKey ?? '').trim() || (process.env.BRAVE_SEARCH_API_KEY ?? '').trim();
  const tavilyKey = (cfg?.tavilyApiKey ?? '').trim() || (process.env.TAVILY_API_KEY ?? '').trim();
  const fetchFn = createProxyAwareServerFetch(params.fetchImpl);

  if (provider === 'searxng') {
    if (!searxngUrl || !/^https?:\/\//i.test(searxngUrl)) {
      return {
        ok: false,
        query: params.query,
        results: [],
        error: 'SearXNG is selected as the default web search provider, but no valid SearXNG URL is configured. Configure it in Settings -> Chat -> Web Search or set OSMAT_SEARXNG_URL.',
      };
    }
    try {
      const hit = await searchViaSearxng(searxngUrl, params.query, params.maxResults, fetchFn, params.signal);
      if (hit) return hit;
    } catch { /* reported below */ }
    return { ok: false, query: params.query, results: [], error: 'SearXNG web search failed or returned no results.' };
  }

  if (provider === 'brave') {
    if (!braveKey) {
      return {
        ok: false,
        query: params.query,
        results: [],
        error: 'Brave Search is selected as the default web search provider, but no Brave API key is configured. Add one in Settings -> Chat -> Web Search or set BRAVE_SEARCH_API_KEY.',
      };
    }
    try {
      const hit = await searchViaBrave(braveKey, params.query, params.maxResults, fetchFn, params.signal);
      if (hit) return hit;
    } catch { /* reported below */ }
    return { ok: false, query: params.query, results: [], error: 'Brave Search failed or returned no results.' };
  }

  if (provider === 'tavily') {
    if (!tavilyKey) {
      return {
        ok: false,
        query: params.query,
        results: [],
        error: 'Tavily is selected as the default web search provider, but no Tavily API key is configured. Add one in Settings -> Chat -> Web Search or set TAVILY_API_KEY.',
      };
    }
    try {
      const hit = await searchViaTavily(tavilyKey, params.query, params.maxResults, fetchFn, params.signal);
      if (hit) return hit;
    } catch { /* reported below */ }
    return { ok: false, query: params.query, results: [], error: 'Tavily web search failed or returned no results.' };
  }

  if (!searxngUrl && !braveKey && !tavilyKey) return null;
  if (searxngUrl && /^https?:\/\//i.test(searxngUrl)) {
    try {
      const hit = await searchViaSearxng(searxngUrl, params.query, params.maxResults, fetchFn, params.signal);
      if (hit) return hit;
    } catch { /* fall through */ }
  }
  if (braveKey) {
    try {
      const hit = await searchViaBrave(braveKey, params.query, params.maxResults, fetchFn, params.signal);
      if (hit) return hit;
    } catch { /* fall through */ }
  }
  if (tavilyKey) {
    try {
      const hit = await searchViaTavily(tavilyKey, params.query, params.maxResults, fetchFn, params.signal);
      if (hit) return hit;
    } catch { /* fall through */ }
  }
  return null;
}

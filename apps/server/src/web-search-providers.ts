/**
 * Optional multi-provider web search backends (`web-search-providers.ts`):
 * Supports configured SearXNG (`OSMAT_SEARXNG_URL`), Brave Search (`BRAVE_SEARCH_API_KEY`),
 * and Tavily (`TAVILY_API_KEY`) before falling back to DuckDuckGo HTML scraping.
 *
 * Author: Tanner
 */
import type { WebSearchHit, WebSearchResult } from '@osmat/protocol';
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
    if (!isValidHttpUrl(item.url)) continue;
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
    if (!isValidHttpUrl(item.url)) continue;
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
    if (!isValidHttpUrl(item.url)) continue;
    const title = cleanSnippet(item.title, 180);
    if (!title) continue;
    results.push({ title, url: item.url.trim(), snippet: cleanSnippet(item.content, 320) });
  }
  return results.length > 0 ? { ok: true, query, results } : null;
}

/**
 * Tries configured API-backed search engines (`OSMAT_SEARXNG_URL` -> `BRAVE_SEARCH_API_KEY` -> `TAVILY_API_KEY`).
 * Returns `null` when none are configured or all fail so callers fall back cleanly to DuckDuckGo HTML.
 */
export async function tryConfiguredWebSearchProviders(params: {
  query: string;
  maxResults: number;
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<WebSearchResult | null> {
  const searxngUrl = (process.env.OSMAT_SEARXNG_URL ?? '').trim();
  const braveKey = (process.env.BRAVE_SEARCH_API_KEY ?? '').trim();
  const tavilyKey = (process.env.TAVILY_API_KEY ?? '').trim();
  if (!searxngUrl && !braveKey && !tavilyKey) return null;

  const fetchFn = createProxyAwareServerFetch(params.fetchImpl);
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

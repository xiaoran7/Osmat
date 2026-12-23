import type { WireToolSchema } from '@osmat/protocol';

/**
 * Pure TypeScript tokenized, synonym-aware tool search & Top-K ranking (`tool-search.ts`).
 * Extracted from `agent-loop-turn-helpers.ts` to keep every module concise and well under 800 lines.
 * Browser & Node isomorphic TypeScript (zero `node:*` imports).
 * Author: Tanner
 */

export const DEFAULT_TOOL_SEARCH_LIMIT = 5;

const TOOL_SEARCH_STOPWORDS = new Set([
  'a', 'an', 'the', 'to', 'for', 'of', 'in', 'on', 'by', 'with', 'and', 'or', 'is', 'be', 'from', 'into', 'at',
]);

const TOOL_SEARCH_ALIASES = new Map<string, string>([
  ['webpage', 'web'], ['website', 'web'], ['page', 'web'], ['http', 'web'], ['https', 'web'],
  ['internet', 'web'], ['online', 'web'], ['browser', 'web'], ['browse', 'web'],
  ['link', 'url'], ['download', 'fetch'], ['get', 'fetch'], ['scrape', 'fetch'], ['curl', 'fetch'],
  ['documentation', 'doc'], ['docs', 'doc'],
  ['find', 'search'], ['lookup', 'search'], ['query', 'search'], ['locate', 'search'], ['scan', 'search'],
  ['rg', 'grep'], ['ripgrep', 'grep'], ['regex', 'grep'],
  ['inspect', 'view'], ['show', 'view'], ['open', 'view'], ['load', 'view'], ['read', 'view'],
  ['observe', 'view'], ['see', 'view'], ['check', 'view'],
  ['remove', 'delete'], ['rm', 'delete'], ['unlink', 'delete'], ['erase', 'delete'],
  ['dir', 'list'], ['directory', 'list'], ['folder', 'list'], ['ls', 'list'],
  ['pattern', 'glob'], ['wildcard', 'glob'],
  ['ast', 'outline'], ['structure', 'outline'],
  ['definition', 'symbol'], ['declaration', 'symbol'], ['function', 'symbol'], ['class', 'symbol'],
  ['win', 'desktop'], ['win32', 'desktop'], ['gui', 'desktop'], ['hwnd', 'window'], ['uia', 'desktop'],
  ['click', 'act'], ['tap', 'act'], ['type', 'act'], ['hotkey', 'act'], ['keyboard', 'act'], ['mouse', 'act'],
  ['screenshot', 'capture'],
  ['mobile', 'phone'], ['device', 'phone'], ['start', 'launch'],
  ['music', 'media'], ['audio', 'media'], ['playback', 'media'], ['volume', 'media'],
  ['pause', 'media'], ['play', 'media'], ['song', 'media'],
  ['checklist', 'todo'], ['plan', 'todo'],
  ['playbook', 'skill'], ['workflow', 'skill'],
  ['spawn', 'delegate'], ['child', 'delegate'], ['worker', 'delegate'], ['agent', 'subagent'],
  ['bash', 'shell'], ['terminal', 'shell'], ['cmd', 'command'], ['exec', 'execute'], ['run', 'execute'],
  ['script', 'codemode'], ['sandbox', 'codemode'], ['js', 'codemode'], ['javascript', 'codemode'],
  ['note', 'memory'], ['remember', 'memory'], ['fact', 'memory'],
]);

function stemSearchToken(token: string): string {
  const len = token.length;
  if (len <= 3) return token;
  if (token.endsWith('s')) {
    if (len > 4 && token.endsWith('ies')) return `${token.slice(0, -3)}y`;
    if (len > 4 && token.endsWith('sses')) return token.slice(0, -2);
    if (len > 5 && (token.endsWith('ches') || token.endsWith('shes') || token.endsWith('xes'))) {
      return token.slice(0, -2);
    }
    const prev = token.charCodeAt(len - 2);
    return prev !== 115 && prev !== 117 && prev !== 105 ? token.slice(0, -1) : token;
  }
  if (len > 5 && token.endsWith('ing')) return token.slice(0, -3);
  if (len > 4 && token.endsWith('ed')) return token.slice(0, -2);
  return token;
}

function normalizeSearchToken(rawToken: string): string {
  const direct = TOOL_SEARCH_ALIASES.get(rawToken);
  if (direct !== undefined) return direct;
  const stemmed = stemSearchToken(rawToken);
  return stemmed === rawToken ? rawToken : (TOOL_SEARCH_ALIASES.get(stemmed) ?? stemmed);
}

function splitSearchTokens(text: string): string[] {
  const spaced = text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
  return spaced.match(/[a-z0-9]+|[\u4e00-\u9fff]+/g) ?? [];
}

function buildTokenSets(text: string): { raw: Set<string>; norm: Set<string> } {
  const tokens = splitSearchTokens(text);
  const raw = new Set(tokens);
  const norm = new Set(tokens.map(normalizeSearchToken));
  return { raw, norm };
}

function hasPrefix(set: ReadonlySet<string>, prefix: string): boolean {
  for (const token of set) {
    if (token.startsWith(prefix)) return true;
  }
  return false;
}

function scoreFieldToken(
  field: { raw: ReadonlySet<string>; norm: ReadonlySet<string> },
  raw: string,
  norm: string,
  weights: { exact: number; norm: number; rawPrefix: number; normPrefix: number; minPrefixLen: number },
): number {
  if (field.raw.has(raw)) return weights.exact;
  if (field.norm.has(norm)) return weights.norm;
  if (raw.length >= weights.minPrefixLen && hasPrefix(field.raw, raw)) return weights.rawPrefix;
  if (weights.normPrefix > 0 && norm.length >= weights.minPrefixLen && hasPrefix(field.norm, norm)) {
    return weights.normPrefix;
  }
  return 0;
}

const NAME_WEIGHTS = { exact: 40, norm: 30, rawPrefix: 18, normPrefix: 15, minPrefixLen: 2 } as const;
const DESC_WEIGHTS = { exact: 14, norm: 10, rawPrefix: 5, normPrefix: 0, minPrefixLen: 3 } as const;

function scoreDeferredToolSchema(
  schema: WireToolSchema,
  rawQuery: string,
  queryPairs: ReadonlyArray<{ raw: string; norm: string }>,
): number {
  const nameLower = schema.name.toLowerCase();
  const descLower = schema.description.toLowerCase();
  let score = 0;

  if (nameLower === rawQuery) score += 1000;
  else if (nameLower.startsWith(rawQuery)) score += 120;
  if (rawQuery.length >= 2 && nameLower.includes(rawQuery)) score += 80;
  if (rawQuery.length >= 3 && descLower.includes(rawQuery)) score += 20;

  const hasSubstringHit = score > 0;
  if (queryPairs.length === 0) return score;

  const nameTokens = buildTokenSets(schema.name);
  const descTokens = buildTokenSets(schema.description);
  let matchedTokens = 0;
  for (const { raw, norm } of queryPairs) {
    const namePoints = scoreFieldToken(nameTokens, raw, norm, NAME_WEIGHTS);
    const descPoints = scoreFieldToken(descTokens, raw, norm, DESC_WEIGHTS);
    const delta = namePoints + descPoints;
    if (delta > 0) {
      score += delta;
      matchedTokens += 1;
    }
  }

  if (matchedTokens === 0 && !hasSubstringHit) return 0;
  if (queryPairs.length > 1 && matchedTokens > 0) {
    score += Math.round((matchedTokens / queryPairs.length) * 30);
    if (matchedTokens === queryPairs.length) score += 25;
  }
  return score;
}

export function rankDeferredTools(
  deferredToolPool: readonly WireToolSchema[],
  activeSchemaMap: ReadonlyMap<string, WireToolSchema>,
  rawQuery: string,
  limit?: number,
): WireToolSchema[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q || q === '*' || q === 'all') {
    return deferredToolPool.filter((s) => !activeSchemaMap.has(s.name));
  }

  const topK =
    typeof limit === 'number' && Number.isFinite(limit) && limit > 0
      ? Math.trunc(limit)
      : DEFAULT_TOOL_SEARCH_LIMIT;

  const rawTokens = splitSearchTokens(q);
  const filteredTokens = rawTokens.filter((tok) => !TOOL_SEARCH_STOPWORDS.has(tok));
  const effectiveTokens = filteredTokens.length > 0 ? filteredTokens : rawTokens;
  const seen = new Set<string>();
  const queryPairs: Array<{ raw: string; norm: string }> = [];
  for (const raw of effectiveTokens) {
    const norm = normalizeSearchToken(raw);
    const key = `${raw}|${norm}`;
    if (!seen.has(key)) {
      seen.add(key);
      queryPairs.push({ raw, norm });
    }
  }

  const scored: Array<{ schema: WireToolSchema; score: number; index: number }> = [];
  for (let i = 0; i < deferredToolPool.length; i += 1) {
    const schema = deferredToolPool[i]!;
    if (activeSchemaMap.has(schema.name)) continue;
    const score = scoreDeferredToolSchema(schema, q, queryPairs);
    if (score > 0) scored.push({ schema, score, index: i });
  }
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.slice(0, topK).map((entry) => entry.schema);
}

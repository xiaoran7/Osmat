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
  ['bg', 'background'],
  ['script', 'codemode'], ['sandbox', 'codemode'], ['js', 'codemode'], ['javascript', 'codemode'],
  ['note', 'memory'], ['remember', 'memory'], ['fact', 'memory'],
  // Curated Chinese domain aliases mapped directly to canonical normalized tokens
  ['天气', 'weather'], ['气象', 'weather'], ['预报', 'weather'],
  ['查询', 'search'], ['检索', 'search'], ['搜索', 'search'], ['查找', 'search'],
  ['桌面', 'desktop'], ['窗口', 'window'],
  ['截图', 'capture'], ['截屏', 'capture'], ['屏幕', 'screen'],
  ['后台', 'background'], ['进程', 'process'],
  ['网页', 'web'], ['网络', 'web'], ['网站', 'web'], ['联网', 'web'], ['抓取', 'fetch'],
  ['文件', 'file'], ['目录', 'list'], ['读取', 'view'], ['删除', 'delete'],
  ['终端', 'shell'], ['命令', 'command'], ['执行', 'execute'],
  ['手机', 'phone'], ['安卓', 'android'], ['设备', 'phone'], ['媒体', 'media'], ['音乐', 'media'],
  ['记忆', 'memory'], ['笔记', 'memory'], ['记住', 'memory'],
  ['技能', 'skill'], ['工作流', 'skill'],
  ['待办', 'todo'], ['清单', 'todo'], ['计划', 'todo'],
  ['子代理', 'subagent'], ['代理', 'subagent'], ['委派', 'delegate'], ['分派', 'delegate'],
]);

const PRESERVED_DOUBLE_CONSONANTS = new Set(['l', 's', 'f', 'z', 'd']);
const ASCII_VOWELS = new Set(['a', 'e', 'i', 'o', 'u']);

function stemSearchTokenParts(token: string): { stem: string; silentECandidate?: string } {
  const len = token.length;
  if (len <= 3) return { stem: token };
  if (token.endsWith('s')) {
    if (len > 4 && token.endsWith('ies')) return { stem: `${token.slice(0, -3)}y` };
    if (len > 4 && token.endsWith('sses')) return { stem: token.slice(0, -2) };
    if (len > 5 && (token.endsWith('ches') || token.endsWith('shes') || token.endsWith('xes'))) {
      return { stem: token.slice(0, -2) };
    }
    const prev = token.charCodeAt(len - 2);
    return { stem: prev !== 115 && prev !== 117 && prev !== 105 ? token.slice(0, -1) : token };
  }
  if (len > 4 && token.endsWith('ied')) return { stem: `${token.slice(0, -3)}y` };
  let base: string | undefined;
  if (len > 5 && token.endsWith('ing')) base = token.slice(0, -3);
  else if (len > 4 && token.endsWith('ed')) base = token.slice(0, -2);
  if (base !== undefined) {
    const last = base[base.length - 1]!;
    const isDoubled = base.length >= 2 && last === base[base.length - 2];
    if (isDoubled) {
      const shouldCollapse =
        base.length >= 4 &&
        last >= 'a' &&
        last <= 'z' &&
        !ASCII_VOWELS.has(last) &&
        !PRESERVED_DOUBLE_CONSONANTS.has(last);
      return { stem: shouldCollapse ? base.slice(0, -1) : base };
    }
    return { stem: base, silentECandidate: !base.endsWith('e') ? `${base}e` : undefined };
  }
  return { stem: token };
}

function resolveSearchTokenNorms(rawToken: string): { norm: string; altNorm?: string } {
  const direct = TOOL_SEARCH_ALIASES.get(rawToken);
  if (direct !== undefined) return { norm: direct };
  const { stem, silentECandidate } = stemSearchTokenParts(rawToken);
  if (stem === rawToken) return { norm: rawToken };
  const stemAlias = TOOL_SEARCH_ALIASES.get(stem);
  if (stemAlias !== undefined) return { norm: stemAlias };
  if (silentECandidate !== undefined) {
    const silentEAlias = TOOL_SEARCH_ALIASES.get(silentECandidate);
    if (silentEAlias !== undefined) return { norm: silentEAlias };
  }
  return { norm: stem, altNorm: silentECandidate };
}

function splitSearchTokens(text: string): string[] {
  const spaced = text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase();
  const spans = spaced.match(/[a-z0-9]+|[\u4e00-\u9fff]+/g);
  if (!spans) return [];
  const tokens: string[] = [];
  for (const span of spans) {
    tokens.push(span);
    if (span.length > 2 && span.charCodeAt(0) >= 0x4e00 && span.charCodeAt(0) <= 0x9fff) {
      for (let i = 0; i <= span.length - 2; i += 1) {
        tokens.push(span.slice(i, i + 2));
        if (span.length > 3 && i + 3 <= span.length) {
          const alias = span.slice(i, i + 3);
          if (TOOL_SEARCH_ALIASES.has(alias)) tokens.push(alias);
        }
      }
    }
  }
  return tokens;
}

function buildTokenSets(text: string): { raw: Set<string>; norm: Set<string> } {
  const tokens = splitSearchTokens(text);
  const raw = new Set(tokens);
  const norm = new Set<string>();
  for (const token of tokens) {
    const resolved = resolveSearchTokenNorms(token);
    norm.add(resolved.norm);
    if (resolved.altNorm !== undefined) norm.add(resolved.altNorm);
  }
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
  altNorm: string | undefined,
  weights: { exact: number; norm: number; rawPrefix: number; normPrefix: number; minPrefixLen: number },
): number {
  if (field.raw.has(raw)) return weights.exact;
  if (field.norm.has(norm) || (altNorm !== undefined && field.norm.has(altNorm))) return weights.norm;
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
  queryPairs: ReadonlyArray<{ raw: string; norm: string; altNorm?: string }>,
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
  for (const { raw, norm, altNorm } of queryPairs) {
    const namePoints = scoreFieldToken(nameTokens, raw, norm, altNorm, NAME_WEIGHTS);
    const descPoints = scoreFieldToken(descTokens, raw, norm, altNorm, DESC_WEIGHTS);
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
  const trimmed = rawQuery.trim();
  const q = trimmed.toLowerCase();
  const explicitLimit =
    typeof limit === 'number' && Number.isFinite(limit) && Math.trunc(limit) > 0
      ? Math.trunc(limit)
      : undefined;

  if (!q || q === '*' || q === 'all') {
    const inactive = deferredToolPool.filter((s) => !activeSchemaMap.has(s.name));
    return explicitLimit !== undefined ? inactive.slice(0, explicitLimit) : inactive;
  }

  const topK = explicitLimit ?? DEFAULT_TOOL_SEARCH_LIMIT;

  const rawTokens = splitSearchTokens(trimmed);
  const filteredTokens = rawTokens.filter((tok) => !TOOL_SEARCH_STOPWORDS.has(tok));
  const effectiveTokens = filteredTokens.length > 0 ? filteredTokens : rawTokens;
  const seen = new Set<string>();
  const queryPairs: Array<{ raw: string; norm: string; altNorm?: string }> = [];
  for (const raw of effectiveTokens) {
    const { norm, altNorm } = resolveSearchTokenNorms(raw);
    const key = `${raw}|${norm}|${altNorm ?? ''}`;
    if (!seen.has(key)) {
      seen.add(key);
      queryPairs.push({ raw, norm, altNorm });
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

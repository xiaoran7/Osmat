/**
 * Bounded-concurrency async Project & Global Rules Resolver with TTL LRU cache (`rules-sync-async.ts`).
 * - Scans `~/.Osmat/rules/*.md` (global), `<workspace>/(AGENTS|AGENT|CLAUDE).md` (root),
 *   and `<workspace>/.Osmat/rules/*.md` (modular workspace rules) using `node:fs/promises`
 *   with bounded concurrency (16) so hot HTTP/SSE/ACP paths never block the Node.js event loop.
 * - Caches resolved results per normalized `(osmatHomeDir, workspaceRoot)` key (max 32 entries, 2s TTL)
 *   with in-flight promise deduplication and explicit mutation invalidation.
 * - Never binds caller `AbortSignal`s to shared in-flight promises.
 * Author: Tanner
 */
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { ProjectRuleItem, ProjectRuleScope } from '@osmat/protocol';
import {
  WORKSPACE_ROOT_RULE_FILES,
  assembleResolvedProjectRules,
  getDisabledSet,
  normalizeHomeDir,
  normalizeRuleFilename,
  normalizeText,
  normalizeWorkspaceKey,
  parseRulesState,
  resolveRulesStatePath,
  type ResolvedProjectRules,
  type RulesStateFile,
} from './rules-sync.js';
import { sameRealPathAsync } from './skill-sync.js';
import { isPathInsideRoot } from './workspace-path-guard.js';

const RULES_SCAN_CONCURRENCY = 16;
const RULES_CACHE_TTL_MS = 2_000;
const RULES_CACHE_MAX_ENTRIES = 32;

interface RulesCacheEntry {
  cachedAt: number;
  result: ResolvedProjectRules;
}

const rulesCache = new Map<string, RulesCacheEntry>();
const rulesInFlight = new Map<string, Promise<ResolvedProjectRules>>();
let cacheGeneration = 0;

function buildCacheKey(osmatHomeDir?: string | null, workspaceRoot?: string | null): string {
  const homeKey = normalizeWorkspaceKey(normalizeHomeDir(osmatHomeDir));
  const wsKey = workspaceRoot?.trim() ? normalizeWorkspaceKey(workspaceRoot.trim()) : '';
  return `${homeKey}\0${wsKey}`;
}

function setRulesCache(key: string, entry: RulesCacheEntry): void {
  if (rulesCache.has(key)) {
    rulesCache.delete(key);
  } else if (rulesCache.size >= RULES_CACHE_MAX_ENTRIES) {
    const oldestKey = rulesCache.keys().next().value;
    if (oldestKey !== undefined) {
      rulesCache.delete(oldestKey);
    }
  }
  rulesCache.set(key, entry);
}

/**
 * Invalidates cached project rule resolutions.
 * - No arguments: clears all cached entries.
 * - `osmatHomeDir` only: clears all workspace entries under that Osmat home (e.g. global rule mutations).
 * - `osmatHomeDir` + `workspaceRoot`: clears only that specific workspace entry.
 */
export function invalidateProjectRulesCache(
  osmatHomeDir?: string | null,
  workspaceRoot?: string | null,
): void {
  cacheGeneration += 1;
  if (!osmatHomeDir?.trim()) {
    rulesCache.clear();
    rulesInFlight.clear();
    return;
  }
  if (workspaceRoot?.trim()) {
    const key = buildCacheKey(osmatHomeDir, workspaceRoot);
    rulesCache.delete(key);
    rulesInFlight.delete(key);
    return;
  }
  const prefix = `${normalizeWorkspaceKey(normalizeHomeDir(osmatHomeDir))}\0`;
  for (const key of rulesCache.keys()) {
    if (key.startsWith(prefix)) rulesCache.delete(key);
  }
  for (const key of rulesInFlight.keys()) {
    if (key.startsWith(prefix)) rulesInFlight.delete(key);
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  let nextIndex = 0;
  const runWorker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const idx = nextIndex;
      nextIndex += 1;
      results[idx] = await worker(items[idx]!, idx);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

async function loadRulesStateAsync(homeDir: string): Promise<RulesStateFile> {
  try {
    const raw = await readFile(resolveRulesStatePath(homeDir), 'utf8');
    return parseRulesState(JSON.parse(raw) as Partial<RulesStateFile>);
  } catch {
    return parseRulesState(null);
  }
}

async function resolveSafeRulesDirAsync(root: string, scope: ProjectRuleScope): Promise<string | null> {
  try {
    const realRoot = await realpath(resolve(root));
    if (!(await stat(realRoot)).isDirectory()) return null;
    if (scope === 'workspace-root') return realRoot;
    let current = realRoot;
    for (const name of scope === 'workspace' ? ['.Osmat', 'rules'] : ['rules']) {
      const child = join(current, name);
      const info = await lstat(child);
      if (!info.isDirectory() || info.isSymbolicLink()) return null;
      current = await realpath(child);
      if (!isPathInsideRoot(realRoot, current)) return null;
    }
    return current;
  } catch {
    return null;
  }
}

async function scanModularRulesDirAsync(
  dirPath: string,
  scope: 'global' | 'workspace',
  prefixLabel: string,
  disabled: Set<string>,
): Promise<ProjectRuleItem[]> {
  let rootReal: string;
  try {
    rootReal = await realpath(dirPath);
  } catch {
    return [];
  }
  let entries;
  try {
    entries = (await readdir(dirPath, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }

  const candidates: string[] = [];
  for (const ent of entries) {
    if (ent.name.startsWith('.') || ent.isSymbolicLink() || !ent.isFile()) continue;
    const checked = normalizeRuleFilename(scope, ent.name);
    if (!checked.ok || checked.filename !== ent.name) continue;
    candidates.push(ent.name);
  }
  if (candidates.length === 0) return [];

  const scanned = await mapWithConcurrency(
    candidates,
    RULES_SCAN_CONCURRENCY,
    async (name): Promise<ProjectRuleItem | null> => {
      const fullPath = join(dirPath, name);
      try {
        const linkStat = await lstat(fullPath);
        if (linkStat.isSymbolicLink() || !linkStat.isFile()) return null;
        const realCandidate = await realpath(fullPath);
        if (!isPathInsideRoot(rootReal, realCandidate)) return null;
        const content = await readFile(realCandidate, 'utf8');
        const id = `${scope}:${name}`;
        return {
          id,
          name,
          scope,
          relativePath: `${prefixLabel}/${name}`,
          enabled: !disabled.has(id),
          charCount: normalizeText(content).length,
          content,
          updatedAt: linkStat.mtime.toISOString(),
        };
      } catch {
        return null;
      }
    },
  );

  const items: ProjectRuleItem[] = [];
  for (const item of scanned) {
    if (item) items.push(item);
  }
  return items;
}

async function scanWorkspaceRootRulesAsync(
  workspaceRoot: string,
  disabled: Set<string>,
): Promise<ProjectRuleItem[]> {
  const absRoot = resolve(workspaceRoot);
  let rootReal: string;
  try {
    rootReal = await realpath(absRoot);
    if (!(await stat(rootReal)).isDirectory()) return [];
  } catch {
    return [];
  }

  const scanned = await Promise.all(
    WORKSPACE_ROOT_RULE_FILES.map(async (filename): Promise<ProjectRuleItem | null> => {
      const candidate = join(rootReal, filename);
      try {
        const st = await lstat(candidate);
        if (st.isSymbolicLink() || !st.isFile()) return null;
        const realCandidate = await realpath(candidate);
        if (!isPathInsideRoot(rootReal, realCandidate)) return null;
        const content = await readFile(realCandidate, 'utf8');
        const id = `workspace-root:${filename}`;
        return {
          id,
          name: filename,
          scope: 'workspace-root',
          relativePath: filename,
          enabled: !disabled.has(id),
          charCount: normalizeText(content).length,
          content,
          updatedAt: st.mtime.toISOString(),
        };
      } catch {
        return null;
      }
    }),
  );

  const items: ProjectRuleItem[] = [];
  for (const item of scanned) {
    if (item) items.push(item);
  }
  return items;
}

async function computeEnabledProjectRulesAsync(
  osmatHomeDir?: string | null,
  workspaceRoot?: string | null,
): Promise<ResolvedProjectRules> {
  const homeDir = normalizeHomeDir(osmatHomeDir);
  const trimmedWs = workspaceRoot?.trim() || '';
  const absWs = trimmedWs ? resolve(trimmedWs) : '';

  const [state, globalRulesDir, wsRulesDir] = await Promise.all([
    loadRulesStateAsync(homeDir),
    resolveSafeRulesDirAsync(homeDir, 'global'),
    absWs ? resolveSafeRulesDirAsync(absWs, 'workspace') : Promise.resolve(null),
  ]);
  const disabled = getDisabledSet(state, workspaceRoot);
  const shouldScanWsModular = Boolean(wsRulesDir) && !(await sameRealPathAsync(globalRulesDir, wsRulesDir!));

  const [globalRules, rootRules, workspaceRules] = await Promise.all([
    globalRulesDir
      ? scanModularRulesDirAsync(globalRulesDir, 'global', '~/.Osmat/rules', disabled)
      : Promise.resolve<ProjectRuleItem[]>([]),
    absWs
      ? scanWorkspaceRootRulesAsync(absWs, disabled)
      : Promise.resolve<ProjectRuleItem[]>([]),
    shouldScanWsModular
      ? scanModularRulesDirAsync(wsRulesDir!, 'workspace', '.Osmat/rules', disabled)
      : Promise.resolve<ProjectRuleItem[]>([]),
  ]);

  return assembleResolvedProjectRules([...globalRules, ...rootRules, ...workspaceRules]);
}

/**
 * Async TTL-cached project rules resolver for hot HTTP, SSE, and ACP paths.
 * Deduplicates concurrent loads for the same `(osmatHomeDir, workspaceRoot)` without binding caller AbortSignals.
 */
export async function resolveEnabledProjectRulesAsync(
  osmatHomeDir?: string | null,
  workspaceRoot?: string | null,
): Promise<ResolvedProjectRules> {
  const cacheKey = buildCacheKey(osmatHomeDir, workspaceRoot);
  const now = Date.now();
  const cached = rulesCache.get(cacheKey);
  if (cached && now - cached.cachedAt < RULES_CACHE_TTL_MS) {
    setRulesCache(cacheKey, cached);
    return cached.result;
  }

  const existingFlight = rulesInFlight.get(cacheKey);
  if (existingFlight) {
    return existingFlight;
  }

  const startGeneration = cacheGeneration;
  const task = computeEnabledProjectRulesAsync(osmatHomeDir, workspaceRoot).then((result) => {
    if (cacheGeneration === startGeneration) {
      setRulesCache(cacheKey, { cachedAt: Date.now(), result });
    }
    return result;
  });

  rulesInFlight.set(cacheKey, task);
  try {
    return await task;
  } finally {
    if (rulesInFlight.get(cacheKey) === task) {
      rulesInFlight.delete(cacheKey);
    }
  }
}

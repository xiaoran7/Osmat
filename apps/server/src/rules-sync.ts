/**
 * Server-side Project & Global Rules Discovery, Atomic CRUD, and Assembly (`rules-sync.ts`).
 * - Scans `~/.Osmat/rules/*.md` (global), `<workspace>/(AGENTS|AGENT|CLAUDE).md` (root),
 *   and `<workspace>/.Osmat/rules/*.md` (modular workspace rules) in deterministic order.
 * - Persists per-rule disabled states in `<osmatHomeDir>/rules-state.json` separately from
 *   private agent memory (`MEMORY.md`, `USER.md`), which are strictly excluded.
 * - Computes exact character counts and truncation status via `truncateAgentsMdSmart`.
 * Author: Tanner
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ProjectRuleItem, ProjectRuleScope, ProjectRulesSummary } from '@osmat/protocol';
import { AGENTS_MD_MAX_CHARS, truncateAgentsMdSmart } from '@osmat/harness';
import { resolveDefaultOsmatHomeDir } from './osmat-home.js';
import { readJsonFileSafe, writeAtomicUtf8Sync } from './product-store-io.js';
import { invalidateProjectRulesCache } from './rules-sync-async.js';
import { sameRealPath } from './skill-sync.js';
import { isPathInsideRoot } from './workspace-path-guard.js';

export const WORKSPACE_ROOT_RULE_FILES = ['AGENTS.md', 'AGENT.md', 'CLAUDE.md'] as const;
const RESERVED_RULE_FILENAMES = new Set(['memory.md', 'user.md', 'readme.md']);
const MODULAR_RULE_FILE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}\.md$/;

export interface RulesStateFile {
  version: 1;
  disabledGlobal: string[];
  disabledWorkspaces: Record<string, string[]>;
}

export interface ResolvedProjectRules {
  content?: string;
  summary: ProjectRulesSummary;
}

export type RuleMutationOutcome =
  | { ok: true; rule?: ProjectRuleItem; summary: ProjectRulesSummary }
  | { ok: false; status: number; error: string; message: string };

export function normalizeHomeDir(osmatHomeDir?: string | null): string {
  return osmatHomeDir?.trim() ? resolve(osmatHomeDir.trim()) : resolveDefaultOsmatHomeDir();
}

export function normalizeWorkspaceKey(workspaceRoot: string): string {
  const abs = resolve(workspaceRoot.trim());
  let canonical = abs;
  try {
    canonical = realpathSync.native(abs);
  } catch {
    /* fall back to lexical resolve when workspace path does not exist */
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

export function normalizeText(raw: string): string {
  return (raw.indexOf('\r') === -1 ? raw : raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n')).trim();
}

function isWithinDirSync(rootReal: string, targetPath: string): boolean {
  try {
    return isPathInsideRoot(rootReal, realpathSync.native(targetPath));
  } catch {
    return false;
  }
}

function resolveSafeRulesDir(root: string, scope: ProjectRuleScope, create = false): string | null {
  try {
    if (scope === 'global' && create) mkdirSync(root, { recursive: true });
    const realRoot = realpathSync.native(resolve(root));
    if (!statSync(realRoot).isDirectory()) return null;
    if (scope === 'workspace-root') return realRoot;
    let current = realRoot;
    for (const name of scope === 'workspace' ? ['.Osmat', 'rules'] : ['rules']) {
      const child = join(current, name);
      const info = lstatSync(child, { throwIfNoEntry: false });
      if (!info && create) mkdirSync(child);
      else if (!info?.isDirectory() || info.isSymbolicLink()) return null;
      current = realpathSync.native(child);
      if (!isPathInsideRoot(realRoot, current)) return null;
    }
    return current;
  } catch {
    return null;
  }
}

export function resolveRulesStatePath(osmatHomeDir?: string | null): string {
  return join(normalizeHomeDir(osmatHomeDir), 'rules-state.json');
}

export function parseRulesState(raw: Partial<RulesStateFile> | null | undefined): RulesStateFile {
  const disabledGlobal = Array.isArray(raw?.disabledGlobal)
    ? raw.disabledGlobal.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : [];
  const disabledWorkspaces: Record<string, string[]> = {};
  if (raw?.disabledWorkspaces && typeof raw.disabledWorkspaces === 'object' && !Array.isArray(raw.disabledWorkspaces)) {
    for (const [key, list] of Object.entries(raw.disabledWorkspaces)) {
      if (!key.trim() || !Array.isArray(list)) continue;
      const clean = list.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
      if (clean.length === 0) continue;
      const canonicalKey = normalizeWorkspaceKey(key);
      const merged = new Set(disabledWorkspaces[canonicalKey] ?? []);
      for (const id of clean) merged.add(id);
      disabledWorkspaces[canonicalKey] = [...merged].sort();
    }
  }
  return { version: 1, disabledGlobal, disabledWorkspaces };
}

function loadRulesState(osmatHomeDir?: string | null): RulesStateFile {
  return parseRulesState(readJsonFileSafe<Partial<RulesStateFile>>(resolveRulesStatePath(osmatHomeDir)));
}

function saveRulesState(osmatHomeDir: string | null | undefined, state: RulesStateFile): void {
  const homeDir = normalizeHomeDir(osmatHomeDir);
  mkdirSync(homeDir, { recursive: true });
  writeAtomicUtf8Sync(resolveRulesStatePath(homeDir), `${JSON.stringify(state, null, 2)}\n`);
}

export function getDisabledSet(state: RulesStateFile, workspaceRoot?: string | null): Set<string> {
  const disabled = new Set<string>(state.disabledGlobal);
  if (workspaceRoot?.trim()) {
    const wsList = state.disabledWorkspaces[normalizeWorkspaceKey(workspaceRoot)] ?? [];
    for (const id of wsList) disabled.add(id);
  }
  return disabled;
}

function setRuleEnabledState(
  osmatHomeDir: string | null | undefined,
  workspaceRoot: string | null | undefined,
  scope: ProjectRuleScope,
  ruleId: string,
  enabled: boolean,
): void {
  const state = loadRulesState(osmatHomeDir);
  if (scope === 'global') {
    const next = new Set(state.disabledGlobal);
    if (enabled) next.delete(ruleId);
    else next.add(ruleId);
    state.disabledGlobal = [...next].sort();
  } else if (workspaceRoot?.trim()) {
    const key = normalizeWorkspaceKey(workspaceRoot);
    const next = new Set(state.disabledWorkspaces[key] ?? []);
    if (enabled) next.delete(ruleId);
    else next.add(ruleId);
    if (next.size > 0) state.disabledWorkspaces[key] = [...next].sort();
    else delete state.disabledWorkspaces[key];
  }
  saveRulesState(osmatHomeDir, state);
}

export function normalizeRuleFilename(
  scope: ProjectRuleScope,
  rawName: string,
): { ok: true; filename: string } | { ok: false; error: string; message: string } {
  const trimmed = rawName.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('/') || trimmed.includes('\\') || trimmed === '.' || trimmed === '..') {
    return { ok: false, error: 'invalid_rule_name', message: 'Rule filename must not contain path separators or traversal segments.' };
  }
  if (scope === 'workspace-root') {
    if ((WORKSPACE_ROOT_RULE_FILES as readonly string[]).includes(trimmed)) {
      return { ok: true, filename: trimmed };
    }
    return {
      ok: false,
      error: 'invalid_root_rule_name',
      message: `Root workspace rules must be one of: ${WORKSPACE_ROOT_RULE_FILES.join(', ')}.`,
    };
  }
  const withExt = trimmed.toLowerCase().endsWith('.md') ? trimmed : `${trimmed}.md`;
  if (RESERVED_RULE_FILENAMES.has(withExt.toLowerCase())) {
    return { ok: false, error: 'reserved_rule_name', message: `"${withExt}" is reserved and cannot be used as a rule file.` };
  }
  if (!MODULAR_RULE_FILE_RE.test(withExt)) {
    return {
      ok: false,
      error: 'invalid_rule_name',
      message: 'Rule filename must start with an alphanumeric character and use only letters, numbers, ".", "_", or "-" ending with ".md".',
    };
  }
  return { ok: true, filename: withExt };
}

export function parseRuleId(
  rawId: string,
): { ok: true; scope: ProjectRuleScope; filename: string; id: string } | { ok: false; error: string; message: string } {
  const trimmed = rawId.trim();
  const sep = trimmed.indexOf(':');
  if (sep <= 0) {
    return { ok: false, error: 'invalid_rule_id', message: 'Rule id must be formatted as "<scope>:<filename>".' };
  }
  const rawScope = trimmed.slice(0, sep);
  const rawName = trimmed.slice(sep + 1);
  if (rawScope !== 'global' && rawScope !== 'workspace-root' && rawScope !== 'workspace') {
    return { ok: false, error: 'invalid_scope', message: 'Rule scope must be "global", "workspace-root", or "workspace".' };
  }
  const checked = normalizeRuleFilename(rawScope, rawName);
  if (!checked.ok) return checked;
  return { ok: true, scope: rawScope, filename: checked.filename, id: `${rawScope}:${checked.filename}` };
}

function scanModularRulesDir(
  dirPath: string,
  scope: 'global' | 'workspace',
  prefixLabel: string,
  disabled: Set<string>,
): ProjectRuleItem[] {
  if (!existsSync(dirPath)) return [];
  let rootReal: string;
  try {
    rootReal = realpathSync(dirPath);
  } catch {
    return [];
  }
  let entries;
  try {
    entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
  const items: ProjectRuleItem[] = [];
  for (const ent of entries) {
    if (ent.name.startsWith('.') || ent.isSymbolicLink() || !ent.isFile()) continue;
    const checked = normalizeRuleFilename(scope, ent.name);
    if (!checked.ok || checked.filename !== ent.name) continue;
    const fullPath = join(dirPath, ent.name);
    if (!isWithinDirSync(rootReal, fullPath)) continue;
    try {
      const content = readFileSync(fullPath, 'utf8');
      const st = statSync(fullPath);
      const id = `${scope}:${ent.name}`;
      items.push({
        id,
        name: ent.name,
        scope,
        relativePath: `${prefixLabel}/${ent.name}`,
        enabled: !disabled.has(id),
        charCount: normalizeText(content).length,
        content,
        updatedAt: st.mtime.toISOString(),
      });
    } catch {
      /* ignore unreadable rule file */
    }
  }
  return items;
}

function scanWorkspaceRootRules(workspaceRoot: string, disabled: Set<string>): ProjectRuleItem[] {
  const absRoot = resolve(workspaceRoot);
  let rootReal: string;
  try {
    rootReal = realpathSync.native(absRoot);
    if (!statSync(rootReal).isDirectory()) return [];
  } catch {
    return [];
  }
  const items: ProjectRuleItem[] = [];
  for (const filename of WORKSPACE_ROOT_RULE_FILES) {
    const candidate = join(rootReal, filename);
    let st;
    try {
      st = lstatSync(candidate, { throwIfNoEntry: false });
    } catch {
      continue;
    }
    if (!st || st.isSymbolicLink() || !st.isFile()) continue;
    try {
      const realCandidate = realpathSync.native(candidate);
      if (!isPathInsideRoot(rootReal, realCandidate)) continue;
      const content = readFileSync(realCandidate, 'utf8');
      const id = `workspace-root:${filename}`;
      items.push({
        id,
        name: filename,
        scope: 'workspace-root',
        relativePath: filename,
        enabled: !disabled.has(id),
        charCount: normalizeText(content).length,
        content,
        updatedAt: st.mtime.toISOString(),
      });
    } catch {
      /* ignore unreadable root instruction file */
    }
  }
  return items;
}

function formatAssembledRules(enabledRules: ReadonlyArray<ProjectRuleItem>): string {
  const nonEmpty = enabledRules
    .map((rule) => ({ rule, text: normalizeText(rule.content) }))
    .filter((entry) => entry.text.length > 0);
  if (nonEmpty.length === 0) return '';
  if (nonEmpty.length === 1 && nonEmpty[0]!.rule.scope === 'workspace-root') {
    return nonEmpty[0]!.text;
  }
  return nonEmpty
    .map(({ rule, text }) => `<!-- rule: ${rule.relativePath} (${rule.scope}) -->\n${text}`)
    .join('\n\n');
}

export function assembleResolvedProjectRules(rules: ProjectRuleItem[]): ResolvedProjectRules {
  const enabledRules = rules.filter((r) => r.enabled);
  const assembled = formatAssembledRules(enabledRules);
  const trunc = truncateAgentsMdSmart(assembled, AGENTS_MD_MAX_CHARS);

  return {
    ...(assembled ? { content: assembled } : {}),
    summary: {
      rules,
      enabledCount: enabledRules.length,
      totalCount: rules.length,
      totalChars: assembled.length,
      maxChars: AGENTS_MD_MAX_CHARS,
      truncated: trunc.truncated,
      omittedHeadings: trunc.omittedHeadings,
    },
  };
}

export function resolveEnabledProjectRules(
  osmatHomeDir?: string | null,
  workspaceRoot?: string | null,
): ResolvedProjectRules {
  const homeDir = normalizeHomeDir(osmatHomeDir);
  const state = loadRulesState(homeDir);
  const disabled = getDisabledSet(state, workspaceRoot);

  const globalRulesDir = resolveSafeRulesDir(homeDir, 'global');
  const globalRules = globalRulesDir ? scanModularRulesDir(globalRulesDir, 'global', '~/.Osmat/rules', disabled) : [];

  let rootRules: ProjectRuleItem[] = [];
  let workspaceRules: ProjectRuleItem[] = [];
  if (workspaceRoot?.trim()) {
    const absWs = resolve(workspaceRoot.trim());
    rootRules = scanWorkspaceRootRules(absWs, disabled);
    const wsRulesDir = resolveSafeRulesDir(absWs, 'workspace');
    if (wsRulesDir && !sameRealPath(globalRulesDir, wsRulesDir)) {
      workspaceRules = scanModularRulesDir(wsRulesDir, 'workspace', '.Osmat/rules', disabled);
    }
  }

  return assembleResolvedProjectRules([...globalRules, ...rootRules, ...workspaceRules]);
}

function resolveTargetRuleFile(
  osmatHomeDir: string | null | undefined,
  workspaceRoot: string | null | undefined,
  scope: ProjectRuleScope,
  filename: string,
  create = false,
): { ok: true; filePath: string } | { ok: false; status: number; error: string; message: string } {
  const homeDir = normalizeHomeDir(osmatHomeDir);
  const root = scope === 'global' ? homeDir : workspaceRoot?.trim();
  if (!root) {
    return { ok: false, status: 400, error: 'workspace_required', message: 'A registered workspacePath is required for workspace rules.' };
  }
  const dir = resolveSafeRulesDir(root, scope, create);
  if (!dir || (scope === 'workspace' && sameRealPath(join(homeDir, 'rules'), dir))) {
    return { ok: false, status: 400, error: 'invalid_rule_path', message: 'Rule directory is unavailable or outside its scope.' };
  }
  const filePath = join(dir, filename);
  const existing = lstatSync(filePath, { throwIfNoEntry: false });
  if (create && existing) {
    return { ok: false, status: 409, error: 'rule_exists', message: `Rule "${filename}" already exists.` };
  }
  if (!create && (!existing?.isFile() || !isWithinDirSync(dir, filePath))) {
    return { ok: false, status: 404, error: 'rule_not_found', message: `Rule "${scope}:${filename}" not found.` };
  }
  return { ok: true, filePath };
}

export function createProjectRule(params: {
  osmatHomeDir?: string | null;
  workspaceRoot?: string | null;
  scope: ProjectRuleScope;
  name: string;
  content: string;
  enabled?: boolean;
}): RuleMutationOutcome {
  const checked = normalizeRuleFilename(params.scope, params.name);
  if (!checked.ok) return { ok: false, status: 400, error: checked.error, message: checked.message };

  const target = resolveTargetRuleFile(params.osmatHomeDir, params.workspaceRoot, params.scope, checked.filename, true);
  if (!target.ok) return target;

  writeAtomicUtf8Sync(target.filePath, params.content);

  const ruleId = `${params.scope}:${checked.filename}`;
  setRuleEnabledState(params.osmatHomeDir, params.workspaceRoot, params.scope, ruleId, params.enabled !== false);
  invalidateProjectRulesCache(params.osmatHomeDir, params.scope === 'global' ? undefined : params.workspaceRoot);
  const { summary } = resolveEnabledProjectRules(params.osmatHomeDir, params.workspaceRoot);
  return { ok: true, rule: summary.rules.find((r) => r.id === ruleId), summary };
}

export function updateProjectRule(params: {
  osmatHomeDir?: string | null;
  workspaceRoot?: string | null;
  id: string;
  content?: string;
  enabled?: boolean;
}): RuleMutationOutcome {
  const parsed = parseRuleId(params.id);
  if (!parsed.ok) return { ok: false, status: 400, error: parsed.error, message: parsed.message };

  const target = resolveTargetRuleFile(params.osmatHomeDir, params.workspaceRoot, parsed.scope, parsed.filename);
  if (!target.ok) return target;

  if (typeof params.content === 'string') {
    writeAtomicUtf8Sync(target.filePath, params.content);
  }
  if (typeof params.enabled === 'boolean') {
    setRuleEnabledState(params.osmatHomeDir, params.workspaceRoot, parsed.scope, parsed.id, params.enabled);
  }
  invalidateProjectRulesCache(params.osmatHomeDir, parsed.scope === 'global' ? undefined : params.workspaceRoot);
  const { summary } = resolveEnabledProjectRules(params.osmatHomeDir, params.workspaceRoot);
  return { ok: true, rule: summary.rules.find((r) => r.id === parsed.id), summary };
}

export function deleteProjectRule(params: {
  osmatHomeDir?: string | null;
  workspaceRoot?: string | null;
  id: string;
}): RuleMutationOutcome {
  const parsed = parseRuleId(params.id);
  if (!parsed.ok) return { ok: false, status: 400, error: parsed.error, message: parsed.message };

  const target = resolveTargetRuleFile(params.osmatHomeDir, params.workspaceRoot, parsed.scope, parsed.filename);
  if (!target.ok) return target;

  rmSync(target.filePath, { force: true });
  setRuleEnabledState(params.osmatHomeDir, params.workspaceRoot, parsed.scope, parsed.id, true);
  invalidateProjectRulesCache(params.osmatHomeDir, parsed.scope === 'global' ? undefined : params.workspaceRoot);
  const { summary } = resolveEnabledProjectRules(params.osmatHomeDir, params.workspaceRoot);
  return { ok: true, summary };
}

/**
 * Server-side Lifecycle Hooks Discovery & Atomic CRUD (`hooks-sync.ts`).
 * - Discovers global scripts in `~/.Osmat/hooks/` and workspace scripts in `<workspace>/.Osmat/hooks/`.
 * - Persists per-hook disabled states in `<osmatHomeDir>/hooks-state.json`.
 * - Integrates with `hooks-trust.ts` so every workspace hook exposes its SHA-256 trust status.
 * Author: Tanner
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  AGENT_HOOK_EVENT_NAMES,
  type AgentHookEventName,
  type HookDocument,
  type HookScope,
  type HooksSummary,
} from '@osmat/protocol';
import {
  approveWorkspaceHook,
  computeHookSha256,
  getWorkspaceHookTrustStatus,
  resolveSafeWorkspaceHookFile,
  resolveSafeWorkspaceHooksDir,
  revokeWorkspaceHook,
} from './hooks-trust.js';
import { resolveDefaultOsmatHomeDir } from './osmat-home.js';
import { readJsonFileSafe, writeAtomicUtf8Sync } from './product-store-io.js';
import { sameRealPath } from './skill-sync.js';
import { isPathInsideRoot } from './workspace-path-guard.js';

const HOOK_FILENAME_RE = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/;
const ALLOWED_HOOK_EXTENSIONS = new Set(['', '.sh', '.bash', '.zsh', '.mjs', '.js', '.cjs', '.py', '.ps1', '.cmd', '.bat']);

interface HooksStateFile {
  version: 1;
  disabledGlobal: string[];
  disabledWorkspaces: Record<string, string[]>;
}

export interface DiscoveredHookEntry {
  hook: HookDocument;
  filePath: string;
}

export interface DiscoveredHooksResult {
  entries: DiscoveredHookEntry[];
  summary: HooksSummary;
}

export type HookMutationOutcome =
  | { ok: true; hook?: HookDocument; summary: HooksSummary }
  | { ok: false; status: number; error: string; message: string };

function normalizeHomeDir(osmatHomeDir?: string | null): string {
  return osmatHomeDir?.trim() ? resolve(osmatHomeDir.trim()) : resolveDefaultOsmatHomeDir();
}

function normalizeWorkspaceKey(workspaceRoot: string): string {
  const abs = resolve(workspaceRoot);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function resolveHooksStatePath(osmatHomeDir?: string | null): string {
  return join(normalizeHomeDir(osmatHomeDir), 'hooks-state.json');
}

function loadHooksState(osmatHomeDir?: string | null): HooksStateFile {
  const raw = readJsonFileSafe<Partial<HooksStateFile>>(resolveHooksStatePath(osmatHomeDir));
  const disabledGlobal = Array.isArray(raw?.disabledGlobal)
    ? raw.disabledGlobal.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : [];
  const disabledWorkspaces: Record<string, string[]> = {};
  if (raw?.disabledWorkspaces && typeof raw.disabledWorkspaces === 'object' && !Array.isArray(raw.disabledWorkspaces)) {
    for (const [key, list] of Object.entries(raw.disabledWorkspaces)) {
      if (Array.isArray(list)) {
        const clean = list.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
        if (clean.length > 0) disabledWorkspaces[key] = clean;
      }
    }
  }
  return { version: 1, disabledGlobal, disabledWorkspaces };
}

function saveHooksState(osmatHomeDir: string | null | undefined, state: HooksStateFile): void {
  const homeDir = normalizeHomeDir(osmatHomeDir);
  mkdirSync(homeDir, { recursive: true });
  writeAtomicUtf8Sync(resolveHooksStatePath(homeDir), `${JSON.stringify(state, null, 2)}\n`);
}

function getDisabledSet(state: HooksStateFile, workspaceRoot?: string | null): Set<string> {
  const disabled = new Set<string>(state.disabledGlobal);
  if (workspaceRoot?.trim()) {
    const wsList = state.disabledWorkspaces[normalizeWorkspaceKey(workspaceRoot)] ?? [];
    for (const id of wsList) disabled.add(id);
  }
  return disabled;
}

function setHookEnabledState(
  osmatHomeDir: string | null | undefined,
  workspaceRoot: string | null | undefined,
  scope: HookScope,
  hookId: string,
  enabled: boolean,
): void {
  const state = loadHooksState(osmatHomeDir);
  if (scope === 'global') {
    const next = new Set(state.disabledGlobal);
    if (enabled) next.delete(hookId);
    else next.add(hookId);
    state.disabledGlobal = [...next].sort();
  } else if (workspaceRoot?.trim()) {
    const key = normalizeWorkspaceKey(workspaceRoot);
    const next = new Set(state.disabledWorkspaces[key] ?? []);
    if (enabled) next.delete(hookId);
    else next.add(hookId);
    if (next.size > 0) state.disabledWorkspaces[key] = [...next].sort();
    else delete state.disabledWorkspaces[key];
  }
  saveHooksState(osmatHomeDir, state);
}

export function isAgentHookEventName(value: unknown): value is AgentHookEventName {
  return typeof value === 'string' && (AGENT_HOOK_EVENT_NAMES as readonly string[]).includes(value);
}

export function resolveHookEventFromFilename(filename: string): AgentHookEventName | null {
  const trimmed = filename.trim();
  if (!trimmed || !HOOK_FILENAME_RE.test(trimmed)) return null;
  const dotIdx = trimmed.indexOf('.');
  const stem = dotIdx === -1 ? trimmed : trimmed.slice(0, dotIdx);
  const ext = dotIdx === -1 ? '' : trimmed.slice(dotIdx).toLowerCase();
  if (!isAgentHookEventName(stem)) return null;
  if (!ALLOWED_HOOK_EXTENSIONS.has(ext)) return null;
  return stem;
}

export function normalizeHookFilename(
  eventName: AgentHookEventName,
  rawName?: string,
): { ok: true; filename: string; eventName: AgentHookEventName } | { ok: false; error: string; message: string } {
  const candidate = rawName?.trim() ? rawName.trim() : eventName;
  if (candidate.includes('\0') || candidate.includes('/') || candidate.includes('\\') || candidate === '.' || candidate === '..') {
    return { ok: false, error: 'invalid_hook_name', message: 'Hook filename must not contain path separators or traversal segments.' };
  }
  const detected = resolveHookEventFromFilename(candidate);
  if (!detected || detected !== eventName) {
    return {
      ok: false,
      error: 'invalid_hook_name',
      message: `Hook filename must be "${eventName}" or "${eventName}.<ext>" (e.g. .mjs, .js, .sh, .py).`,
    };
  }
  return { ok: true, filename: candidate, eventName };
}

export function parseHookId(
  rawId: string,
): { ok: true; scope: HookScope; filename: string; eventName: AgentHookEventName; id: string } | { ok: false; error: string; message: string } {
  const trimmed = rawId.trim();
  const sep = trimmed.indexOf(':');
  if (sep <= 0) {
    return { ok: false, error: 'invalid_hook_id', message: 'Hook id must be formatted as "<scope>:<filename>".' };
  }
  const rawScope = trimmed.slice(0, sep);
  const rawName = trimmed.slice(sep + 1);
  if (rawScope !== 'global' && rawScope !== 'workspace') {
    return { ok: false, error: 'invalid_scope', message: 'Hook scope must be "global" or "workspace".' };
  }
  const detected = resolveHookEventFromFilename(rawName);
  if (!detected) {
    return { ok: false, error: 'invalid_hook_name', message: `Unsupported hook filename "${rawName}".` };
  }
  return { ok: true, scope: rawScope, filename: rawName, eventName: detected, id: `${rawScope}:${rawName}` };
}

function resolveSafeGlobalHooksDir(osmatHomeDir: string, create = false): string | null {
  try {
    if (create) mkdirSync(osmatHomeDir, { recursive: true });
    const realHome = realpathSync.native(resolve(osmatHomeDir));
    if (!statSync(realHome).isDirectory()) return null;
    const hooksDir = join(realHome, 'hooks');
    const st = lstatSync(hooksDir, { throwIfNoEntry: false });
    if (!st) {
      if (!create) return null;
      mkdirSync(hooksDir);
    } else if (st.isSymbolicLink() || !st.isDirectory()) {
      return null;
    }
    const realHooks = realpathSync.native(hooksDir);
    if (!isPathInsideRoot(realHome, realHooks)) return null;
    return realHooks;
  } catch {
    return null;
  }
}

function scanHooksDir(params: {
  dirPath: string;
  scope: HookScope;
  prefixLabel: string;
  disabled: Set<string>;
  osmatHomeDir: string;
  workspaceRoot?: string | null;
}): DiscoveredHookEntry[] {
  const { dirPath, scope, prefixLabel, disabled, osmatHomeDir, workspaceRoot } = params;
  if (!existsSync(dirPath)) return [];
  let rootReal: string;
  try {
    rootReal = realpathSync.native(dirPath);
  } catch {
    return [];
  }
  let entries;
  try {
    entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
  const items: DiscoveredHookEntry[] = [];
  for (const ent of entries) {
    if (ent.name.startsWith('.') || ent.isSymbolicLink() || !ent.isFile()) continue;
    const eventName = resolveHookEventFromFilename(ent.name);
    if (!eventName) continue;
    const fullPath = join(dirPath, ent.name);
    try {
      const realFile = realpathSync.native(fullPath);
      if (!isPathInsideRoot(rootReal, realFile)) continue;
      if (scope === 'workspace' && workspaceRoot) {
        const safe = resolveSafeWorkspaceHookFile(workspaceRoot, ent.name, false);
        if (!safe.ok || !safe.exists) continue;
      }
      const content = readFileSync(realFile, 'utf8');
      const st = statSync(realFile);
      const sha256 = computeHookSha256(realFile);
      const trust = scope === 'global'
        ? { status: 'trusted' as const }
        : getWorkspaceHookTrustStatus(workspaceRoot!, ent.name, sha256, osmatHomeDir);
      const id = `${scope}:${ent.name}`;
      items.push({
        filePath: realFile,
        hook: {
          id,
          eventName,
          name: ent.name,
          scope,
          relativePath: `${prefixLabel}/${ent.name}`,
          enabled: !disabled.has(id),
          sha256,
          trustStatus: trust.status,
          ...(trust.approvedAt ? { approvedAt: trust.approvedAt } : {}),
          content,
          updatedAt: st.mtime.toISOString(),
        },
      });
    } catch {
      /* ignore unreadable hook file */
    }
  }
  return items;
}

export function discoverHooks(
  osmatHomeDir?: string | null,
  workspaceRoot?: string | null,
): DiscoveredHooksResult {
  const homeDir = normalizeHomeDir(osmatHomeDir);
  const state = loadHooksState(homeDir);
  const disabled = getDisabledSet(state, workspaceRoot);

  const globalDir = resolveSafeGlobalHooksDir(homeDir, false);
  const globalEntries = globalDir
    ? scanHooksDir({ dirPath: globalDir, scope: 'global', prefixLabel: '~/.Osmat/hooks', disabled, osmatHomeDir: homeDir })
    : [];

  let workspaceEntries: DiscoveredHookEntry[] = [];
  if (workspaceRoot?.trim()) {
    const safeWsDir = resolveSafeWorkspaceHooksDir(workspaceRoot.trim(), false);
    if (safeWsDir.ok && safeWsDir.exists && !sameRealPath(globalDir, safeWsDir.hooksDir)) {
      workspaceEntries = scanHooksDir({
        dirPath: safeWsDir.hooksDir,
        scope: 'workspace',
        prefixLabel: '.Osmat/hooks',
        disabled,
        osmatHomeDir: homeDir,
        workspaceRoot: workspaceRoot.trim(),
      });
    }
  }

  const entries = [...globalEntries, ...workspaceEntries];
  const hooks = entries.map((e) => e.hook);
  return {
    entries,
    summary: {
      hooks,
      enabledCount: hooks.filter((h) => h.enabled).length,
      totalCount: hooks.length,
      untrustedCount: hooks.filter((h) => h.trustStatus !== 'trusted').length,
    },
  };
}

function resolveTargetHookFile(
  osmatHomeDir: string | null | undefined,
  workspaceRoot: string | null | undefined,
  scope: HookScope,
  filename: string,
  create = false,
): { ok: true; filePath: string } | { ok: false; status: number; error: string; message: string } {
  const homeDir = normalizeHomeDir(osmatHomeDir);
  if (scope === 'workspace') {
    if (!workspaceRoot?.trim()) {
      return { ok: false, status: 400, error: 'workspace_required', message: 'A registered workspacePath is required for workspace hooks.' };
    }
    const safe = resolveSafeWorkspaceHookFile(workspaceRoot.trim(), filename, create);
    if (!safe.ok) return { ok: false, status: 400, error: safe.error, message: safe.message };
    if (sameRealPath(join(homeDir, 'hooks'), safe.hooksDir)) {
      return { ok: false, status: 400, error: 'invalid_hook_path', message: 'Workspace hooks directory overlaps global hooks directory.' };
    }
    if (create && safe.exists) {
      return { ok: false, status: 409, error: 'hook_exists', message: `Hook "${filename}" already exists.` };
    }
    if (!create && !safe.exists) {
      return { ok: false, status: 404, error: 'hook_not_found', message: `Hook "workspace:${filename}" not found.` };
    }
    return { ok: true, filePath: safe.filePath };
  }

  const dir = resolveSafeGlobalHooksDir(homeDir, create);
  if (!dir) {
    return { ok: false, status: 400, error: 'invalid_hook_path', message: 'Global hooks directory is unavailable.' };
  }
  const filePath = join(dir, filename);
  const existing = lstatSync(filePath, { throwIfNoEntry: false });
  if (create && existing) {
    return { ok: false, status: 409, error: 'hook_exists', message: `Hook "${filename}" already exists.` };
  }
  if (!create && (!existing || existing.isSymbolicLink() || !existing.isFile())) {
    return { ok: false, status: 404, error: 'hook_not_found', message: `Hook "global:${filename}" not found.` };
  }
  if (!create) {
    try {
      if (!isPathInsideRoot(dir, realpathSync.native(filePath))) {
        return { ok: false, status: 400, error: 'invalid_hook_path', message: 'Hook path escapes global hooks directory.' };
      }
    } catch {
      return { ok: false, status: 404, error: 'hook_not_found', message: `Hook "global:${filename}" not found.` };
    }
  }
  return { ok: true, filePath };
}

function makeExecutableBestEffort(filePath: string): void {
  if (process.platform === 'win32') return;
  try {
    chmodSync(filePath, 0o755);
  } catch {
    /* ignore chmod failures on restricted filesystems */
  }
}

export function createHook(params: {
  osmatHomeDir?: string | null;
  workspaceRoot?: string | null;
  scope: HookScope;
  eventName: AgentHookEventName;
  name?: string;
  content: string;
  enabled?: boolean;
}): HookMutationOutcome {
  const checked = normalizeHookFilename(params.eventName, params.name);
  if (!checked.ok) return { ok: false, status: 400, error: checked.error, message: checked.message };
  const target = resolveTargetHookFile(params.osmatHomeDir, params.workspaceRoot, params.scope, checked.filename, true);
  if (!target.ok) return target;

  writeAtomicUtf8Sync(target.filePath, params.content);
  makeExecutableBestEffort(target.filePath);

  const hookId = `${params.scope}:${checked.filename}`;
  setHookEnabledState(params.osmatHomeDir, params.workspaceRoot, params.scope, hookId, params.enabled !== false);
  const { summary } = discoverHooks(params.osmatHomeDir, params.workspaceRoot);
  return { ok: true, hook: summary.hooks.find((h) => h.id === hookId), summary };
}

export function updateHook(params: {
  osmatHomeDir?: string | null;
  workspaceRoot?: string | null;
  id: string;
  content?: string;
  enabled?: boolean;
}): HookMutationOutcome {
  const parsed = parseHookId(params.id);
  if (!parsed.ok) return { ok: false, status: 400, error: parsed.error, message: parsed.message };
  const target = resolveTargetHookFile(params.osmatHomeDir, params.workspaceRoot, parsed.scope, parsed.filename, false);
  if (!target.ok) return target;

  if (typeof params.content === 'string') {
    writeAtomicUtf8Sync(target.filePath, params.content);
    makeExecutableBestEffort(target.filePath);
  }
  if (typeof params.enabled === 'boolean') {
    setHookEnabledState(params.osmatHomeDir, params.workspaceRoot, parsed.scope, parsed.id, params.enabled);
  }
  const { summary } = discoverHooks(params.osmatHomeDir, params.workspaceRoot);
  return { ok: true, hook: summary.hooks.find((h) => h.id === parsed.id), summary };
}

export function deleteHook(params: {
  osmatHomeDir?: string | null;
  workspaceRoot?: string | null;
  id: string;
}): HookMutationOutcome {
  const parsed = parseHookId(params.id);
  if (!parsed.ok) return { ok: false, status: 400, error: parsed.error, message: parsed.message };
  const target = resolveTargetHookFile(params.osmatHomeDir, params.workspaceRoot, parsed.scope, parsed.filename, false);
  if (!target.ok) return target;

  rmSync(target.filePath, { force: true });
  setHookEnabledState(params.osmatHomeDir, params.workspaceRoot, parsed.scope, parsed.id, true);
  if (parsed.scope === 'workspace' && params.workspaceRoot?.trim()) {
    revokeWorkspaceHook(params.workspaceRoot.trim(), parsed.filename, params.osmatHomeDir);
  }
  const { summary } = discoverHooks(params.osmatHomeDir, params.workspaceRoot);
  return { ok: true, summary };
}

export function setHookTrust(params: {
  osmatHomeDir?: string | null;
  workspaceRoot?: string | null;
  id: string;
  approved: boolean;
}): HookMutationOutcome {
  const parsed = parseHookId(params.id);
  if (!parsed.ok) return { ok: false, status: 400, error: parsed.error, message: parsed.message };
  if (parsed.scope !== 'workspace') {
    return { ok: false, status: 400, error: 'global_hook_always_trusted', message: 'Global hooks are trusted by default and do not require workspace approval.' };
  }
  if (!params.workspaceRoot?.trim()) {
    return { ok: false, status: 400, error: 'workspace_required', message: 'A registered workspacePath is required to trust workspace hooks.' };
  }
  if (params.approved) {
    const res = approveWorkspaceHook(params.workspaceRoot.trim(), parsed.filename, params.osmatHomeDir);
    if (!res.ok) {
      return { ok: false, status: res.error === 'hook_not_found' ? 404 : 400, error: res.error, message: res.message };
    }
  } else {
    revokeWorkspaceHook(params.workspaceRoot.trim(), parsed.filename, params.osmatHomeDir);
  }
  const { summary } = discoverHooks(params.osmatHomeDir, params.workspaceRoot);
  return { ok: true, hook: summary.hooks.find((h) => h.id === parsed.id), summary };
}

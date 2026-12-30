/**
 * Git & Filesystem Helpers + SQLite Row Codecs for WorktreeSlotManager (`worktree-git-helpers.ts`).
 * Author: Tanner
 */
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { access } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type {
  FileChangeLedgerEntry,
  WorkspaceDecisionRecord,
  WorktreeConflictIntent,
  WorktreeSlotRecord,
  WorktreeSlotStatus,
} from '@osmat/protocol';
import { matchesCollabGlob, normalizeCollabRelPath } from '@osmat/harness';
import type { SqliteDatabaseLike } from './product-sqlite-schema.js';
import { createProtectedDataDirContext, resolveJailedWorkspacePath } from './workspace-jail.js';
import { isPathInsideRoot } from './workspace-path-guard.js';
import { isSlotManagedLocalPath } from './worktree-include-guard.js';

const DEFAULT_INCLUDE_FILES = ['.env', '.env.local'];
const MAX_INCLUDE_FILE_BYTES = 2 * 1024 * 1024;

export interface GitExecResult {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
  maxBufferExceeded?: boolean;
}

export function execGit(cwd: string, args: string[], timeoutMs = 20_000, env?: Record<string, string>): Promise<GitExecResult> {
  return new Promise((done) => {
    execFile(
      'git',
      args,
      { cwd, windowsHide: true, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, ...(env ? { env: { ...process.env, ...env } } : {}) },
      (err, stdout, stderr) => {
        const outStr = typeof stdout === 'string' ? stdout : String(stdout ?? '');
        const errStr = typeof stderr === 'string' ? stderr : String(stderr ?? '');
        if (!err) {
          done({ ok: true, code: 0, stdout: outStr, stderr: errStr });
          return;
        }
        const rawCode = (err as { code?: unknown }).code;
        const code = typeof rawCode === 'number' ? Number(rawCode) : 1;
        done({ ok: false, code, stdout: outStr, stderr: errStr || err.message, ...(rawCode === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? { maxBufferExceeded: true } : {}) });
      },
    );
  });
}

export function sha256FileSafe(filePath: string, opts?: { normalizeLineEndings?: boolean }): string | null {
  try {
    if (!existsSync(filePath) || !statSync(filePath).isFile()) return null;
    const raw = readFileSync(filePath);
    const content = opts?.normalizeLineEndings
      ? raw.toString('utf8').replace(/\r\n/g, '\n')
      : raw;
    return createHash('sha256').update(content).digest('hex');
  } catch {
    return null;
  }
}

export function safeUnlinkJunctionOrSymlink(targetPath: string): void {
  const lst = lstatSync(targetPath, { throwIfNoEntry: false });
  if (!lst?.isSymbolicLink()) return;
  unlinkSync(targetPath);
}

interface RegisteredWorktreeInfo {
  listOk: boolean;
  locked: boolean;
  lockReason?: string;
  prunable: boolean;
}

export function normalizeComparablePath(targetPath: string): string {
  const resolved = resolve(targetPath);
  let canonical = resolved;
  try {
    canonical = realpathSync.native(resolved);
  } catch {
    // Path may not exist; fall back to resolved path.
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

async function inspectRegisteredWorktree(
  mainRepoPath: string,
  worktreePath: string,
): Promise<RegisteredWorktreeInfo> {
  const res = await execGit(mainRepoPath, ['worktree', 'list', '--porcelain', '-z']);
  if (!res.ok) {
    return { listOk: false, locked: false, prunable: false };
  }
  const targetKey = normalizeComparablePath(worktreePath);
  let currentPath: string | null = null;
  let currentLocked = false;
  let currentLockReason: string | undefined;
  let currentPrunable = false;

  const flush = (): RegisteredWorktreeInfo | null => {
    if (currentPath && normalizeComparablePath(currentPath) === targetKey) {
      return {
        listOk: true,
        locked: currentLocked,
        lockReason: currentLockReason,
        prunable: currentPrunable,
      };
    }
    return null;
  };

  for (const token of res.stdout.split('\0')) {
    if (token === '') {
      const matched = flush();
      if (matched) return matched;
      currentPath = null;
      currentLocked = false;
      currentLockReason = undefined;
      currentPrunable = false;
      continue;
    }
    if (token.startsWith('worktree ')) {
      currentPath = token.slice('worktree '.length);
    } else if (token === 'locked') {
      currentLocked = true;
    } else if (token.startsWith('locked ')) {
      currentLocked = true;
      currentLockReason = token.slice('locked '.length).trim() || undefined;
    } else if (token === 'prunable' || token.startsWith('prunable ')) {
      currentPrunable = true;
    }
  }
  return flush() ?? { listOk: true, locked: false, prunable: false };
}

function isWorktreeMetadataBroken(worktreePath: string, wtInfo: RegisteredWorktreeInfo): boolean {
  if (!wtInfo.listOk || wtInfo.locked) return false;
  const dotGitPath = join(worktreePath, '.git');
  const dotGitStat = lstatSync(dotGitPath, { throwIfNoEntry: false });
  if (!dotGitStat) return true;
  if (dotGitStat.isDirectory()) return false;
  if (!dotGitStat.isFile()) return true;

  let raw = '';
  try {
    raw = readFileSync(dotGitPath, 'utf8');
  } catch {
    return true;
  }
  const match = /^gitdir:\s*(.+)$/m.exec(raw);
  if (!match) return true;
  const gitdir = resolve(worktreePath, match[1]!.trim());
  if (existsSync(join(gitdir, 'locked'))) return false;
  if (!existsSync(gitdir) || !existsSync(join(gitdir, 'gitdir'))) return true;
  return wtInfo.prunable;
}

function resolveContainedWorktreePath(worktreesRoot: string, worktreePath: string, gitError?: string): string {
  const suffix = gitError ? ` (git error: ${gitError})` : '';
  const lst = lstatSync(worktreePath, { throwIfNoEntry: false });
  if (!lst || lst.isSymbolicLink()) {
    throw new Error(`Refusing fallback removal for symlink or missing path: ${worktreePath}${suffix}`);
  }
  const realRoot = realpathSync.native(worktreesRoot);
  const realTarget = realpathSync.native(worktreePath);
  const sameRoot =
    process.platform === 'win32'
      ? realRoot.toLowerCase() === realTarget.toLowerCase()
      : realRoot === realTarget;
  if (sameRoot || !isPathInsideRoot(realRoot, realTarget)) {
    throw new Error(`Refusing fallback removal outside managed worktrees root: ${worktreePath}${suffix}`);
  }
  return realTarget;
}

export async function removeWorktreeDirectory(
  mainRepoPath: string,
  worktreesRoot: string,
  worktreePath: string,
): Promise<void> {
  const normalizedTarget = resolve(worktreePath);
  const lst = lstatSync(normalizedTarget, { throwIfNoEntry: false });
  if (!lst) return;
  if (lst.isSymbolicLink()) {
    throw new Error(`Refusing to remove symlink worktree path: ${normalizedTarget}`);
  }

  const wtInfo = await inspectRegisteredWorktree(mainRepoPath, normalizedTarget);
  if (wtInfo.locked) {
    const reasonSuffix = wtInfo.lockReason ? ` (${wtInfo.lockReason})` : '';
    throw new Error(`Refusing to remove locked git worktree: ${normalizedTarget}${reasonSuffix}`);
  }

  if (lst.isDirectory()) {
    safeUnlinkJunctionOrSymlink(join(normalizedTarget, 'node_modules'));
  }
  const removed = await execGit(mainRepoPath, ['worktree', 'remove', '--force', normalizedTarget]);
  if (!lstatSync(normalizedTarget, { throwIfNoEntry: false })) return;

  const gitError = removed.ok ? '' : (removed.stderr.trim() || removed.stdout.trim());
  if (!isWorktreeMetadataBroken(normalizedTarget, wtInfo)) {
    throw new Error(gitError || `Failed to remove git worktree: ${normalizedTarget}`);
  }
  const realTarget = resolveContainedWorktreePath(worktreesRoot, normalizedTarget, gitError);
  rmSync(realTarget, { recursive: true, force: true });
}

export function parsePorcelainPaths(raw: string, opts?: { unstagedOnly?: boolean }): string[] {
  const out = new Set<string>();
  const tokens = raw.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i]!;
    if (entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    const isRenameOrCopy = x === 'R' || x === 'C' || y === 'R' || y === 'C';
    const orig = isRenameOrCopy ? tokens[i + 1] : undefined;
    if (orig !== undefined) i += 1;
    if (opts?.unstagedOnly && y === ' ') continue;
    out.add(entry.slice(3));
    if (orig && (!opts?.unstagedOnly || y === 'R' || y === 'C')) out.add(orig);
  }
  return Array.from(out);
}

export function parseNumstatTotals(raw: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [a, d] = line.split('\t');
    const addN = Number.parseInt(a ?? '', 10);
    const delN = Number.parseInt(d ?? '', 10);
    if (Number.isFinite(addN)) additions += addN;
    if (Number.isFinite(delN)) deletions += delN;
  }
  return { additions, deletions };
}

export function parseNumstatZ(raw: string): { files: string[]; additions: number; deletions: number } {
  const files: string[] = [];
  let additions = 0;
  let deletions = 0;
  for (const entry of raw.split('\0')) {
    if (!entry) continue;
    const firstTab = entry.indexOf('\t');
    if (firstTab === -1) continue;
    const secondTab = entry.indexOf('\t', firstTab + 1);
    if (secondTab === -1) continue;
    const addN = Number.parseInt(entry.slice(0, firstTab), 10);
    const delN = Number.parseInt(entry.slice(firstTab + 1, secondTab), 10);
    if (Number.isFinite(addN)) additions += addN;
    if (Number.isFinite(delN)) deletions += delN;
    const filePath = entry.slice(secondTab + 1);
    if (filePath) files.push(filePath);
  }
  return { files, additions, deletions };
}

export function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(Math.floor(concurrency) || 1, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  let failed = false;

  const worker = async (): Promise<void> => {
    while (!failed) {
      const idx = nextIndex;
      if (idx >= items.length) return;
      nextIndex += 1;
      try {
        results[idx] = await fn(items[idx]!, idx);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}

export function sanitizeBranchSlug(raw: string): string {
  const ascii = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  return ascii || 'task';
}

export function readWorktreeIncludeCandidates(
  realMainRepo: string,
  dataDirCtx = createProtectedDataDirContext(),
): string[] {
  let rawCandidates: string[] = [...DEFAULT_INCLUDE_FILES];
  try {
    const { absPath: includeFile } = resolveJailedWorkspacePath(realMainRepo, '.worktreeinclude', dataDirCtx, false, { enforceIgnore: false });
    const includeLst = lstatSync(includeFile, { throwIfNoEntry: false });
    if (includeLst?.isFile() && includeLst.size <= MAX_INCLUDE_FILE_BYTES) {
      const raw = readFileSync(includeFile, 'utf8');
      const custom = raw
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !l.startsWith('#'));
      if (custom.length > 0) rawCandidates = custom;
    }
  } catch { /* fallback */ }

  const out: string[] = [];
  const seen = new Set<string>();
  for (const relRaw of rawCandidates) {
    const cleanRel = normalizeCollabRelPath(relRaw);
    if (!cleanRel || cleanRel.includes('..') || isAbsolute(cleanRel) || seen.has(cleanRel)) continue;
    seen.add(cleanRel);
    out.push(cleanRel);
  }
  return out;
}

export function copyWorktreeIncludes(
  mainRepoPath: string,
  worktreePath: string,
  opts?: { allowedRelPaths?: ReadonlySet<string> },
): string[] {
  let realMainRepo: string;
  let realWorktree: string;
  try {
    realMainRepo = realpathSync.native(mainRepoPath);
    realWorktree = realpathSync.native(worktreePath);
  } catch {
    return [];
  }
  const dataDirCtx = createProtectedDataDirContext();
  const candidates = readWorktreeIncludeCandidates(realMainRepo, dataDirCtx);

  const copied: string[] = [];
  for (const cleanRel of candidates) {
    if (opts?.allowedRelPaths && !opts.allowedRelPaths.has(cleanRel)) continue;
    try {
      const { absPath: src } = resolveJailedWorkspacePath(realMainRepo, cleanRel, dataDirCtx, false, { enforceIgnore: false });
      const lst = lstatSync(src, { throwIfNoEntry: false });
      if (!lst || lst.isSymbolicLink() || !lst.isFile() || lst.size > MAX_INCLUDE_FILE_BYTES) continue;
      const { absPath: dst } = resolveJailedWorkspacePath(realWorktree, cleanRel, dataDirCtx, false, { enforceIgnore: false });
      if (lstatSync(dst, { throwIfNoEntry: false })) continue;
      mkdirSync(dirname(dst), { recursive: true });
      copyFileSync(src, dst);
      copied.push(cleanRel);
    } catch { /* ignore individual copy error */ }
  }
  return copied;
}

export function tryLinkNodeModules(mainRepoPath: string, worktreePath: string): boolean {
  const mainNm = join(mainRepoPath, 'node_modules');
  const slotNm = join(worktreePath, 'node_modules');
  if (!existsSync(mainNm) || existsSync(slotNm)) return false;
  try {
    if (!statSync(mainNm).isDirectory()) return false;
    for (const lockName of ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock']) {
      const mainHash = sha256FileSafe(join(mainRepoPath, lockName), { normalizeLineEndings: true });
      const slotHash = sha256FileSafe(join(worktreePath, lockName), { normalizeLineEndings: true });
      if (mainHash && slotHash && mainHash !== slotHash) return false;
    }
    symlinkSync(mainNm, slotNm, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch {
    return false;
  }
}

export const SLOTS_DDL_SQL = `
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA busy_timeout = 5000;

  CREATE TABLE IF NOT EXISTS worktree_slots (
    slot_id TEXT PRIMARY KEY,
    repo_key TEXT NOT NULL,
    main_repo_path TEXT NOT NULL,
    worktree_path TEXT NOT NULL,
    branch_name TEXT NOT NULL,
    base_branch TEXT NOT NULL,
    task_title TEXT NOT NULL,
    intent_summary TEXT NOT NULL,
    owner_run_id TEXT,
    owner_session_id TEXT,
    agent_id TEXT,
    status TEXT NOT NULL,
    port_offset INTEGER NOT NULL DEFAULT 10,
    linked_node_modules INTEGER NOT NULL DEFAULT 0,
    copied_includes_json TEXT NOT NULL DEFAULT '[]',
    changed_files_json TEXT NOT NULL DEFAULT '[]',
    additions INTEGER NOT NULL DEFAULT 0,
    deletions INTEGER NOT NULL DEFAULT 0,
    conflict_files_json TEXT NOT NULL DEFAULT '[]',
    conflict_intents_json TEXT NOT NULL DEFAULT '[]',
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_worktree_slots_repo ON worktree_slots(repo_key, status, created_at DESC);
`;

export function ensureSlotsSchema(db: SqliteDatabaseLike): void {
  db.exec(SLOTS_DDL_SQL);
  const cols = db.prepare('PRAGMA table_info(worktree_slots)').all();
  if (!cols.some((col) => String(col.name ?? '') === 'conflict_intents_json')) {
    db.exec("ALTER TABLE worktree_slots ADD COLUMN conflict_intents_json TEXT NOT NULL DEFAULT '[]'");
  }
}

const INTERRUPTED_MERGE_NOTICE =
  'Previous merge was interrupted before completion. Check repository Git status before retrying.';

export function reconcileInterruptedMerges(db: SqliteDatabaseLike): void {
  const rows = db
    .prepare("SELECT slot_id, worktree_path FROM worktree_slots WHERE status = 'merging'")
    .all();
  if (rows.length === 0) return;

  const nowIso = new Date().toISOString();
  const markActiveStmt = db.prepare(
    "UPDATE worktree_slots SET status = 'active', last_error = ?, updated_at = ? WHERE slot_id = ? AND status = 'merging'",
  );
  const markRemovedStmt = db.prepare(
    "UPDATE worktree_slots SET status = 'removed', updated_at = ? WHERE slot_id = ? AND status = 'merging'",
  );

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const row of rows) {
      const slotId = String(row.slot_id ?? '');
      const worktreePath = typeof row.worktree_path === 'string' ? row.worktree_path.trim() : '';
      if (worktreePath && existsSync(worktreePath) && existsSync(join(worktreePath, '.git'))) {
        markActiveStmt.run(INTERRUPTED_MERGE_NOTICE, nowIso, slotId);
      } else {
        markRemovedStmt.run(nowIso, slotId);
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

export interface ConflictIntentSource {
  listRecentChanges(repoKey: string, relPath?: string, limit?: number): FileChangeLedgerEntry[];
  listDecisions(repoKey: string, limit?: number): WorkspaceDecisionRecord[];
}

export function collectConflictIntents(
  conflictFiles: readonly string[],
  slot: Pick<WorktreeSlotRecord, 'repoKey' | 'agentId' | 'taskTitle' | 'intentSummary'>,
  source: ConflictIntentSource,
): WorktreeConflictIntent[] {
  const decisions = source.listDecisions(slot.repoKey, 24);
  const caseInsensitive = process.platform === 'win32';
  const currentSummary = `[${slot.agentId || 'osmat'}: ${slot.taskTitle}] ${slot.intentSummary}`.trim();

  return conflictFiles.map((relPath) => {
    const summaries: string[] = [];
    const seen = new Set<string>();
    const addSummary = (raw: string) => {
      const clean = raw.trim();
      if (!clean || seen.has(clean)) return;
      seen.add(clean);
      summaries.push(clean);
    };

    for (const dec of decisions) {
      if (dec.scopeGlobs.some((glob) => matchesCollabGlob(relPath, glob, caseInsensitive))) {
        addSummary(dec.summary);
      }
    }
    for (const entry of source.listRecentChanges(slot.repoKey, relPath, 3)) {
      addSummary(`[${entry.authorLabel}: ${entry.taskTitle}] ${entry.intentSummary}`);
    }
    addSummary(currentSummary);
    return { relPath, summaries };
  });
}

function parseStrArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function parseConflictIntents(raw: unknown): WorktreeConflictIntent[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: WorktreeConflictIntent[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const obj = item as { relPath?: unknown; summaries?: unknown };
      const relPath = typeof obj.relPath === 'string' ? obj.relPath.trim() : '';
      const summaries = Array.isArray(obj.summaries)
        ? obj.summaries.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        : [];
      if (relPath && summaries.length > 0) out.push({ relPath, summaries });
    }
    return out;
  } catch {
    return [];
  }
}

export function rowToSlot(row: Record<string, unknown>): WorktreeSlotRecord {
  const conflictFiles = parseStrArray(row.conflict_files_json);
  const conflictIntents = parseConflictIntents(row.conflict_intents_json);
  return {
    slotId: String(row.slot_id),
    repoKey: String(row.repo_key),
    mainRepoPath: String(row.main_repo_path),
    worktreePath: String(row.worktree_path),
    branchName: String(row.branch_name),
    baseBranch: String(row.base_branch),
    taskTitle: String(row.task_title),
    intentSummary: String(row.intent_summary),
    ...(typeof row.owner_run_id === 'string' && row.owner_run_id ? { ownerRunId: row.owner_run_id } : {}),
    ...(typeof row.owner_session_id === 'string' && row.owner_session_id ? { ownerSessionId: row.owner_session_id } : {}),
    ...(typeof row.agent_id === 'string' && row.agent_id ? { agentId: row.agent_id } : {}),
    status: String(row.status) as WorktreeSlotStatus,
    portOffset: Number(row.port_offset ?? 10),
    linkedNodeModules: Number(row.linked_node_modules ?? 0) === 1,
    copiedIncludes: parseStrArray(row.copied_includes_json),
    changedFiles: parseStrArray(row.changed_files_json),
    additions: Number(row.additions ?? 0),
    deletions: Number(row.deletions ?? 0),
    ...(conflictFiles.length > 0 ? { conflictFiles } : {}),
    ...(conflictIntents.length > 0 ? { conflictIntents } : {}),
    ...(typeof row.last_error === 'string' && row.last_error ? { lastError: row.last_error } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export type SlotProbeResult =
  | { kind: 'missing'; slot: WorktreeSlotRecord }
  | { kind: 'error'; slot: WorktreeSlotRecord; error: string }
  | {
      kind: 'inspected';
      slot: WorktreeSlotRecord;
      changedFiles: string[];
      additions: number;
      deletions: number;
      changed: boolean;
    };

async function pathExistsAsync(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function probeSlotChanges(slot: WorktreeSlotRecord): Promise<SlotProbeResult> {
  if (!(await pathExistsAsync(slot.worktreePath))) {
    return { kind: 'missing', slot };
  }

  const [porcelain, numstatCommit, numstatWork] = await Promise.all([
    execGit(slot.worktreePath, ['status', '--porcelain=v1', '-z', '--untracked-files=all']),
    execGit(slot.worktreePath, ['diff', '--numstat', '--no-renames', '-z', `${slot.baseBranch}...HEAD`]),
    execGit(slot.worktreePath, ['diff', '--numstat', 'HEAD']),
  ]);

  const failed = [porcelain, numstatCommit, numstatWork].find((result) => !result.ok);
  if (failed) {
    return {
      kind: 'error',
      slot,
      error: failed.stderr.trim() || failed.stdout.trim() || `git probe failed (exit ${failed.code})`,
    };
  }
  const cStat = parseNumstatZ(numstatCommit.stdout);
  const files = new Set(cStat.files);
  for (const f of parsePorcelainPaths(porcelain.stdout)) {
    if (isSlotManagedLocalPath(slot, f)) continue;
    files.add(f);
  }
  const wTot = parseNumstatTotals(numstatWork.stdout);
  const changedFiles = Array.from(files).sort();
  const additions = cStat.additions + wTot.additions;
  const deletions = cStat.deletions + wTot.deletions;
  const changed =
    slot.status === 'error' ||
    additions !== slot.additions ||
    deletions !== slot.deletions ||
    !sameStringArray(changedFiles, slot.changedFiles);
  return { kind: 'inspected', slot, changedFiles, additions, deletions, changed };
}

function selectSlotById(db: SqliteDatabaseLike, slotId: string): WorktreeSlotRecord | null {
  const row = db.prepare('SELECT * FROM worktree_slots WHERE slot_id = ?').get(slotId);
  return row ? rowToSlot(row) : null;
}

export function applySlotProbeUpdates(
  db: SqliteDatabaseLike,
  probes: readonly SlotProbeResult[],
  opts?: { readUnchanged?: boolean; batch?: boolean; onMarkedRemoved?: (slots: WorktreeSlotRecord[]) => void },
): WorktreeSlotRecord[] {
  const needsWrite = (p: SlotProbeResult): boolean =>
    p.kind === 'missing' ||
    (p.kind === 'error'
      ? p.slot.status !== 'error' || (p.slot.lastError ?? '') !== p.error
      : p.changed || p.slot.status === 'error');
  if (!probes.some(needsWrite)) {
    return opts?.readUnchanged ? probes.map((p) => selectSlotById(db, p.slot.slotId) ?? p.slot) : probes.map((p) => p.slot);
  }
  const nowIso = new Date().toISOString();
  const markRemovedStmt = db.prepare(
    "UPDATE worktree_slots SET status = 'removed', updated_at = ? WHERE slot_id = ? AND status NOT IN ('merged', 'removed')",
  );
  const markErrorStmt = db.prepare(
    "UPDATE worktree_slots SET status = 'error', last_error = ?, updated_at = ? WHERE slot_id = ? AND status NOT IN ('merged', 'removed')",
  );
  const updateStatsStmt = db.prepare(
    "UPDATE worktree_slots SET changed_files_json = ?, additions = ?, deletions = ?, status = CASE WHEN status = 'error' THEN 'active' ELSE status END, last_error = CASE WHEN status = 'error' THEN NULL ELSE last_error END, updated_at = ? WHERE slot_id = ? AND status NOT IN ('merged', 'removed')",
  );
  const results = new Array<WorktreeSlotRecord>(probes.length);
  const markedRemoved: WorktreeSlotRecord[] = [];

  const runUpdates = () => {
    for (let i = 0; i < probes.length; i += 1) {
      const probe = probes[i]!;
      if (probe.kind === 'missing') {
        const res = markRemovedStmt.run(nowIso, probe.slot.slotId);
        if (Number(res.changes ?? 0) > 0) {
          const updated: WorktreeSlotRecord = { ...probe.slot, status: 'removed', updatedAt: nowIso };
          results[i] = updated;
          markedRemoved.push(updated);
        } else {
          results[i] =
            selectSlotById(db, probe.slot.slotId) ?? { ...probe.slot, status: probe.slot.status === 'merged' ? 'merged' : 'removed' };
        }
      } else if (probe.kind === 'error') {
        if (probe.slot.status === 'error' && (probe.slot.lastError ?? '') === probe.error) {
          results[i] = opts?.readUnchanged ? (selectSlotById(db, probe.slot.slotId) ?? probe.slot) : probe.slot;
          continue;
        }
        const res = markErrorStmt.run(probe.error, nowIso, probe.slot.slotId);
        results[i] =
          Number(res.changes ?? 0) > 0
            ? { ...probe.slot, status: 'error', lastError: probe.error, updatedAt: nowIso }
            : (selectSlotById(db, probe.slot.slotId) ?? probe.slot);
      } else if (!probe.changed && probe.slot.status !== 'error') {
        results[i] = opts?.readUnchanged ? (selectSlotById(db, probe.slot.slotId) ?? probe.slot) : probe.slot;
      } else {
        const res = updateStatsStmt.run(
          JSON.stringify(probe.changedFiles),
          probe.additions,
          probe.deletions,
          nowIso,
          probe.slot.slotId,
        );
        if (Number(res.changes ?? 0) > 0) {
          const next: WorktreeSlotRecord = {
            ...probe.slot,
            status: probe.slot.status === 'error' ? 'active' : probe.slot.status,
            changedFiles: probe.changedFiles,
            additions: probe.additions,
            deletions: probe.deletions,
            updatedAt: nowIso,
          };
          if (probe.slot.status === 'error') delete next.lastError;
          results[i] = next;
        } else {
          results[i] =
            selectSlotById(db, probe.slot.slotId) ?? {
              ...probe.slot,
              changedFiles: probe.changedFiles,
              additions: probe.additions,
              deletions: probe.deletions,
            };
        }
      }
    }
  };

  if (opts?.batch) {
    db.exec('BEGIN IMMEDIATE');
    try {
      runUpdates();
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  } else {
    runUpdates();
  }
  if (markedRemoved.length > 0) {
    opts?.onMarkedRemoved?.(markedRemoved);
  }
  return results;
}

export const IN_PROGRESS_GIT_MARKERS = [
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'rebase-merge',
  'rebase-apply',
  'BISECT_LOG',
] as const;

export type WorktreeGitStateCheck =
  | { ok: true }
  | { ok: false; code: 'SLOT_BRANCH_MISMATCH' | 'SLOT_GIT_OPERATION_IN_PROGRESS'; error: string };

export async function verifyWorktreeGitState(
  worktreePath: string,
  expectedBranchName: string,
): Promise<WorktreeGitStateCheck> {
  const [gitDirRes, headRes] = await Promise.all([
    execGit(worktreePath, ['rev-parse', '--git-dir']),
    execGit(worktreePath, ['rev-parse', '--symbolic-full-name', 'HEAD']),
  ]);
  if (!gitDirRes.ok || !gitDirRes.stdout.trim()) {
    throw new Error(gitDirRes.stderr.trim() || 'Failed to resolve worktree gitdir.');
  }
  const gitDir = resolve(worktreePath, gitDirRes.stdout.trim());
  for (const marker of IN_PROGRESS_GIT_MARKERS) {
    if (existsSync(join(gitDir, marker))) {
      return {
        ok: false,
        code: 'SLOT_GIT_OPERATION_IN_PROGRESS',
        error: `Worktree has an in-progress Git operation (${marker}). Finish or abort it before merging.`,
      };
    }
  }
  if (!headRes.ok) {
    throw new Error(headRes.stderr.trim() || 'Failed to resolve worktree HEAD.');
  }
  const headRef = headRes.stdout.trim();
  const expectedRef = `refs/heads/${expectedBranchName}`;
  if (headRef !== expectedRef) {
    const actualDesc =
      headRef === 'HEAD' || !headRef
        ? 'detached HEAD'
        : headRef.startsWith('refs/heads/')
          ? `branch "${headRef.slice('refs/heads/'.length)}"`
          : `"${headRef}"`;
    return {
      ok: false,
      code: 'SLOT_BRANCH_MISMATCH',
      error: `Worktree is currently on ${actualDesc} instead of "${expectedBranchName}". Switch back to "${expectedBranchName}" before merging.`,
    };
  }
  return { ok: true };
}

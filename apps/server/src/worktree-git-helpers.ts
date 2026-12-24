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

const DEFAULT_INCLUDE_FILES = ['.env', '.env.local'];
const MAX_INCLUDE_FILE_BYTES = 2 * 1024 * 1024;

export interface GitExecResult {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
}

export function execGit(cwd: string, args: string[], timeoutMs = 20_000): Promise<GitExecResult> {
  return new Promise((done) => {
    execFile(
      'git',
      args,
      { cwd, windowsHide: true, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const outStr = typeof stdout === 'string' ? stdout : String(stdout ?? '');
        const errStr = typeof stderr === 'string' ? stderr : String(stderr ?? '');
        if (!err) {
          done({ ok: true, code: 0, stdout: outStr, stderr: errStr });
          return;
        }
        const code = typeof (err as { code?: unknown }).code === 'number' ? Number((err as { code: number }).code) : 1;
        done({ ok: false, code, stdout: outStr, stderr: errStr || err.message });
      },
    );
  });
}

export function sha256FileSafe(filePath: string): string | null {
  try {
    if (!existsSync(filePath) || !statSync(filePath).isFile()) return null;
    return createHash('sha256').update(readFileSync(filePath)).digest('hex');
  } catch {
    return null;
  }
}

export function safeUnlinkJunctionOrSymlink(targetPath: string): void {
  const lst = lstatSync(targetPath, { throwIfNoEntry: false });
  if (!lst?.isSymbolicLink()) return;
  unlinkSync(targetPath);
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
  if (lst.isDirectory()) {
    safeUnlinkJunctionOrSymlink(join(normalizedTarget, 'node_modules'));
  }
  const removed = await execGit(mainRepoPath, ['worktree', 'remove', '--force', normalizedTarget]);
  if (!lstatSync(normalizedTarget, { throwIfNoEntry: false })) return;

  const gitError = removed.ok ? '' : (removed.stderr.trim() || removed.stdout.trim());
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

export function sanitizeBranchSlug(raw: string): string {
  const ascii = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  return ascii || 'task';
}

export function copyWorktreeIncludes(mainRepoPath: string, worktreePath: string): string[] {
  let realMainRepo: string;
  let realWorktree: string;
  try {
    realMainRepo = realpathSync.native(mainRepoPath);
    realWorktree = realpathSync.native(worktreePath);
  } catch {
    return [];
  }
  const dataDirCtx = createProtectedDataDirContext();
  let candidates: string[] = [...DEFAULT_INCLUDE_FILES];
  try {
    const { absPath: includeFile } = resolveJailedWorkspacePath(realMainRepo, '.worktreeinclude', dataDirCtx);
    const includeLst = lstatSync(includeFile, { throwIfNoEntry: false });
    if (includeLst?.isFile() && includeLst.size <= MAX_INCLUDE_FILE_BYTES) {
      const raw = readFileSync(includeFile, 'utf8');
      const custom = raw
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !l.startsWith('#'));
      if (custom.length > 0) candidates = custom;
    }
  } catch { /* fallback */ }

  const copied: string[] = [];
  for (const relRaw of candidates) {
    const cleanRel = normalizeCollabRelPath(relRaw);
    if (!cleanRel || cleanRel.includes('..') || isAbsolute(cleanRel)) continue;
    try {
      const { absPath: src } = resolveJailedWorkspacePath(realMainRepo, cleanRel, dataDirCtx);
      const lst = lstatSync(src, { throwIfNoEntry: false });
      if (!lst || lst.isSymbolicLink() || !lst.isFile() || lst.size > MAX_INCLUDE_FILE_BYTES) continue;
      const { absPath: dst } = resolveJailedWorkspacePath(realWorktree, cleanRel, dataDirCtx);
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
      const mainHash = sha256FileSafe(join(mainRepoPath, lockName));
      const slotHash = sha256FileSafe(join(worktreePath, lockName));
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

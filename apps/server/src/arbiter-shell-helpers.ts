/**
 * Bounded Directory Expansion & Deadlock-Free Multi-Path Locking Helpers for `ArbiterWorkspaceOps.execShell`
 * (`arbiter-shell-helpers.ts`).
 * - Expands existing directory targets up to `MAX_SHELL_DIR_EXPANSION_FILES` (fail closed above cap or on escape)
 * - Skips `.git`, `node_modules`, forbidden path segments, and Osmat `dataDir`
 * - Acquires nested `RepoArbiter.withRepoPathLock` locks in deduplicated lexicographical order
 * Author: Tanner
 */
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { extractStaticShellMutatingTargets, normalizeCollabRelPath } from '@osmat/harness';
import type { ArbiterWriteCheckResult } from '@osmat/protocol';
import { computeContentReadToken } from './code-intel-and-edit.js';
import { resolveCanonicalRepoIdentity } from './repo-arbiter-schema.js';
import type { RepoArbiter } from './repo-arbiter.js';
import {
  isProtectedDataPath,
  MAX_READ_FILE_BYTES,
  resolveJailedWorkspacePath,
  type ProtectedDataDirContext,
} from './workspace-jail.js';
import { canonicalizeSegment, FORBIDDEN_PATH_SEGMENTS } from './workspace-path-guard.js';

const execFileAsync = promisify(execFile);

export const MAX_SHELL_DIR_EXPANSION_FILES = 256;

export type ShellErrorFn = (command: string, cwd?: string) => string | undefined | Promise<string | undefined>;

export type GuardedShellRunner = <T>(params: {
  command: string;
  cwd?: string;
  onBlocked: (reason: string) => T;
  execute: () => Promise<T>;
}) => Promise<T>;

export function formatShellBlockError(code: string, reason: string): string {
  return reason.startsWith('BLOCKED (') ? reason : `BLOCKED (${code}): ${reason}`;
}

export function normalizeShellCwd(rootDir: string, rawCwd?: string): string | undefined {
  const trimmed = rawCwd?.trim();
  if (!trimmed) return undefined;
  if (isAbsolute(trimmed) || /^[a-zA-Z]:/.test(trimmed)) {
    try {
      const base = realpathSync.native(rootDir);
      let target = resolve(trimmed);
      try {
        target = realpathSync.native(target);
      } catch {
        /* non-existent subdir */
      }
      const rel = relative(base, target).replaceAll('\\', '/');
      if (!rel || rel === '.') return undefined;
      if (rel === '..' || rel.startsWith('../') || isAbsolute(rel) || /^[a-zA-Z]:/.test(rel)) return '..';
      return rel;
    } catch {
      return '..';
    }
  }
  return trimmed;
}

export async function isTrackedFileDirtyInGit(workspaceRoot: string, relPath: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['--literal-pathspecs', 'status', '--porcelain=v1', '-z', '--', relPath],
      {
        cwd: workspaceRoot,
        windowsHide: true,
        timeout: 5_000,
        maxBuffer: 64 * 1024,
      },
    );
    const first = stdout.split('\0').find((entry) => entry.length >= 3);
    if (!first) return false;
    const xy = first.slice(0, 2);
    return xy !== '??' && xy !== '!!' && xy !== '  ';
  } catch {
    return false;
  }
}

export async function checkUnreadGitDirtyGuard(params: {
  arbiter: RepoArbiter;
  runId: string;
  sessionId?: string;
  repoKey: string;
  workspacePath: string;
  relPath: string;
  fileExists: boolean;
  currentDiskHash?: string;
  expectedReadHash?: string;
  isGitRepo?: boolean;
}): Promise<ArbiterWriteCheckResult | null> {
  if (!params.fileExists || !params.currentDiskHash) return null;
  if (
    params.arbiter.hasReadOrSameSessionMatch({
      runId: params.runId,
      sessionId: params.sessionId,
      repoKey: params.repoKey,
      workspacePath: params.workspacePath,
      relPath: params.relPath,
      currentDiskHash: params.currentDiskHash,
      expectedReadHash: params.expectedReadHash,
    })
  ) {
    return null;
  }
  const isGitRepo = params.isGitRepo ?? resolveCanonicalRepoIdentity(params.workspacePath).isGitRepo;
  if (!isGitRepo) return null;
  if (!(await isTrackedFileDirtyInGit(params.workspacePath, params.relPath))) return null;
  const feedback = [
    `BLOCKED (STALE_READ_CONFLICT): "${params.relPath}" has uncommitted local Git changes on disk and has not been read in this run (current hash: ${params.currentDiskHash}).`,
    'Action required: Call read_file first to inspect the current file content and preserve local user changes before applying your edit.',
  ].join('\n');
  return {
    allowed: false,
    code: 'STALE_READ_CONFLICT',
    reason: feedback,
    recoveryInstruction: feedback,
    currentDiskHash: params.currentDiskHash,
  };
}

export async function probeArbiterFile(
  root: string,
  path: string,
  dataDirCtx: ProtectedDataDirContext,
  providedHash = '',
) {
  try {
    const { absPath, relPath } = resolveJailedWorkspacePath(realpathSync.native(root), path, dataDirCtx);
    const info = await stat(absPath).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    if (info && !info.isFile()) {
      return { ok: false, status: 400, error: 'invalid_file_type', message: `Not a regular file: ${relPath}` } as const;
    }
    if (info && info.size > MAX_READ_FILE_BYTES) {
      return { ok: false, status: 413, error: 'file_too_large', message: `File exceeds 16 MiB: ${relPath}` } as const;
    }
    const hash = providedHash || (info ? computeContentReadToken(await readFile(absPath)) : '');
    return { ok: true, relPath, exists: !!info, hash } as const;
  } catch (err) {
    const code = typeof err === 'object' && err !== null && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : undefined;
    const message = err instanceof Error ? err.message : String(err);
    if (code === 'ENOTDIR' || message.includes('(ENOTDIR)') || message.includes('traverses a non-directory')) {
      return { ok: false, status: 400, error: 'not_a_directory', message } as const;
    }
    return { ok: false, status: 403, error: 'workspace_boundary_violation', message } as const;
  }
}

type FailResult = { ok: false; code: string; reason: string };
type ShellDirExpansionResult =
  | { ok: true; files: string[] }
  | FailResult;
type ShellLockPathsResult =
  | { ok: true; lockPaths: string[] }
  | FailResult;

function fail(code: string, detail: string): FailResult {
  return { ok: false, code, reason: `BLOCKED (${code}): ${detail}` };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function getFsErrorCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

function isSkippedDirEntry(name: string): boolean {
  const seg = canonicalizeSegment(name);
  return seg === 'node_modules' || FORBIDDEN_PATH_SEGMENTS.has(seg);
}

export async function expandShellDirectoryTarget(params: {
  rootDir: string;
  rawTarget: string;
  dataDirCtx: ProtectedDataDirContext;
  maxFiles?: number;
}): Promise<ShellDirExpansionResult> {
  const maxFiles = params.maxFiles ?? MAX_SHELL_DIR_EXPANSION_FILES;
  let realRoot: string;
  let absPath: string;
  let relPath: string;
  try {
    realRoot = realpathSync.native(params.rootDir);
    ({ absPath, relPath } = resolveJailedWorkspacePath(realRoot, params.rawTarget, params.dataDirCtx));
  } catch (err) {
    return fail('WORKSPACE_BOUNDARY_VIOLATION', errorMessage(err));
  }

  let targetStat;
  try {
    targetStat = await stat(absPath);
  } catch (err) {
    if (getFsErrorCode(err) === 'ENOENT') return { ok: true, files: [] };
    return fail('SHELL_DIR_INSPECTION_FAILED', `Cannot inspect shell target "${relPath}": ${errorMessage(err)}`);
  }

  if (targetStat.isFile()) return { ok: true, files: [relPath] };
  if (!targetStat.isDirectory()) {
    return fail('SHELL_TARGET_UNSUPPORTED', `Target "${relPath}" is neither a regular file nor a directory.`);
  }

  const visitedRealDirs = new Set<string>();
  const queue: Array<{ abs: string; rel: string }> = [];
  const enqueueDir = (abs: string, rel: string): FailResult | null => {
    try {
      const real = realpathSync.native(abs);
      if (!visitedRealDirs.has(real)) {
        visitedRealDirs.add(real);
        queue.push({ abs, rel });
      }
      return null;
    } catch (err) {
      return fail('SHELL_DIR_INSPECTION_FAILED', `Cannot resolve directory "${rel}": ${errorMessage(err)}`);
    }
  };

  const rootErr = enqueueDir(absPath, relPath);
  if (rootErr) return rootErr;

  const files: string[] = [];
  const pushFile = (fileRel: string): FailResult | null => {
    files.push(fileRel);
    if (files.length > maxFiles) {
      return fail(
        'SHELL_DIR_TARGET_TOO_LARGE',
        `Directory target "${relPath}" exceeds the ${maxFiles}-file safety cap for shell mutation checks.`,
      );
    }
    return null;
  };

  while (queue.length > 0) {
    const current = queue.shift()!;
    let entries;
    try {
      entries = await readdir(current.abs, { withFileTypes: true });
    } catch (err) {
      return fail('SHELL_DIR_INSPECTION_FAILED', `Failed to read directory "${current.rel}": ${errorMessage(err)}`);
    }

    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      if (isSkippedDirEntry(entry.name)) continue;
      const entryAbs = join(current.abs, entry.name);
      if (isProtectedDataPath(params.dataDirCtx, entryAbs)) continue;
      const entryRel = current.rel ? `${current.rel}/${entry.name}` : entry.name;

      if (entry.isSymbolicLink()) {
        let jailed;
        try {
          jailed = resolveJailedWorkspacePath(realRoot, entryRel, params.dataDirCtx);
        } catch (err) {
          return fail(
            'WORKSPACE_BOUNDARY_VIOLATION',
            `Symlink "${entryRel}" inside "${relPath}" failed boundary check: ${errorMessage(err)}`,
          );
        }
        let linkStat;
        try {
          linkStat = await stat(jailed.absPath);
        } catch (err) {
          return fail('SHELL_DIR_INSPECTION_FAILED', `Cannot inspect symlink "${entryRel}": ${errorMessage(err)}`);
        }
        if (linkStat.isFile()) {
          const capErr = pushFile(jailed.relPath);
          if (capErr) return capErr;
        } else if (linkStat.isDirectory()) {
          const dirErr = enqueueDir(jailed.absPath, jailed.relPath);
          if (dirErr) return dirErr;
        } else {
          return fail('SHELL_TARGET_UNSUPPORTED', `Entry "${entryRel}" inside "${relPath}" is not a regular file or directory.`);
        }
        continue;
      }

      if (entry.isDirectory()) {
        const dirErr = enqueueDir(entryAbs, entryRel);
        if (dirErr) return dirErr;
        continue;
      }

      if (entry.isFile()) {
        const capErr = pushFile(entryRel);
        if (capErr) return capErr;
        continue;
      }

      return fail('SHELL_TARGET_UNSUPPORTED', `Entry "${entryRel}" inside "${relPath}" is not a regular file or directory.`);
    }
  }

  return { ok: true, files };
}

function normalizeAndSortLockPaths(paths: readonly string[]): string[] {
  const byKey = new Map<string, string>();
  for (const raw of paths) {
    const norm = normalizeCollabRelPath(raw);
    if (!norm) continue;
    const key = process.platform === 'win32' ? norm.toLowerCase() : norm;
    if (!byKey.has(key)) byKey.set(key, norm);
  }
  return [...byKey.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, norm]) => norm);
}

export async function collectShellLockPaths(params: {
  rootDir: string;
  staticTargets: readonly string[];
  dataDirCtx: ProtectedDataDirContext;
  maxFiles?: number;
}): Promise<ShellLockPathsResult> {
  const lockPaths: string[] = [];
  let realRoot: string;
  try {
    realRoot = realpathSync.native(params.rootDir);
  } catch {
    realRoot = params.rootDir;
  }

  for (const rawTarget of params.staticTargets) {
    let jailed;
    try {
      jailed = resolveJailedWorkspacePath(realRoot, rawTarget, params.dataDirCtx);
    } catch {
      lockPaths.push(rawTarget);
      continue;
    }

    let info = null;
    try {
      info = await stat(jailed.absPath);
    } catch (err) {
      if (getFsErrorCode(err) !== 'ENOENT') {
        lockPaths.push(jailed.relPath);
        continue;
      }
    }

    if (info?.isDirectory()) {
      const expanded = await expandShellDirectoryTarget({
        rootDir: params.rootDir,
        rawTarget: jailed.relPath,
        dataDirCtx: params.dataDirCtx,
        maxFiles: params.maxFiles,
      });
      if (!expanded.ok) return expanded;
      lockPaths.push(jailed.relPath, ...expanded.files);
    } else {
      lockPaths.push(jailed.relPath);
    }
  }

  return { ok: true, lockPaths: normalizeAndSortLockPaths(lockPaths) };
}

export async function withSortedRepoPathLocks<T>(
  arbiter: RepoArbiter,
  repoKey: string,
  workspacePath: string,
  paths: readonly string[],
  fn: () => Promise<T>,
): Promise<T> {
  const sorted = normalizeAndSortLockPaths(paths);
  const acquire = (idx: number): Promise<T> => {
    if (idx >= sorted.length) return fn();
    return arbiter.withRepoPathLock(repoKey, sorted[idx]!, () => acquire(idx + 1), workspacePath);
  };
  return acquire(0);
}

export interface ShellPreflightParams {
  arbiter: RepoArbiter;
  runId: string;
  sessionId?: string;
  repoKey: string;
  rootDir: string;
  dataDirCtx: ProtectedDataDirContext;
  command: string;
  cwd?: string;
  expectedReadHash?: string;
  isGitRepo?: boolean;
  maxFiles?: number;
  skipStaticShellCheck?: boolean;
}

export interface ShellPreSnapshot {
  relPath: string;
  exists: boolean;
  hash: string;
}

export type ShellPreflightResult =
  | {
      allowed: true;
      relCwd?: string;
      staticTargets: string[];
      preSnapshots: ShellPreSnapshot[];
    }
  | (Omit<ArbiterWriteCheckResult, 'allowed' | 'code' | 'reason'> & {
      allowed: false;
      code: string;
      reason: string;
    });

function mapProbeErrorCode(error: string): string {
  if (error === 'workspace_boundary_violation') return 'WORKSPACE_BOUNDARY_VIOLATION';
  if (error === 'file_too_large') return 'FILE_TOO_LARGE';
  return error.toUpperCase();
}

export async function runShellPreflight(params: ShellPreflightParams): Promise<ShellPreflightResult> {
  const relCwd = normalizeShellCwd(params.rootDir, params.cwd);
  if (!params.skipStaticShellCheck) {
    const gate = params.arbiter.checkShellCommand({
      runId: params.runId,
      repoKey: params.repoKey,
      workspacePath: params.rootDir,
      command: params.command,
      ...(relCwd ? { cwd: relCwd } : {}),
    });
    if (!gate.allowed) {
      return {
        ...gate,
        allowed: false,
        code: gate.code ?? 'SHELL_BLOCKED',
        reason: gate.recoveryInstruction || gate.reason || 'Shell command blocked by RepoArbiter.',
      };
    }
  }

  const staticTargets = extractStaticShellMutatingTargets(params.command, relCwd);
  if (staticTargets.length === 0) {
    return { allowed: true, relCwd, staticTargets, preSnapshots: [] };
  }

  const preSnapshots: ShellPreSnapshot[] = [];
  const checkedKeys = new Set<string>();
  const markChecked = (relPath: string): boolean => {
    const key = process.platform === 'win32' ? relPath.toLowerCase() : relPath;
    if (checkedKeys.has(key)) return false;
    checkedKeys.add(key);
    return true;
  };

  const checkFileTarget = async (
    rawPath: string,
  ): Promise<
    | { status: 'ok'; snapshot?: ShellPreSnapshot }
    | { status: 'skip' }
    | { status: 'dir' }
    | { status: 'blocked'; result: Extract<ShellPreflightResult, { allowed: false }> }
  > => {
    const disk = await probeArbiterFile(params.rootDir, rawPath, params.dataDirCtx);
    if (!disk.ok) {
      if (disk.error === 'not_a_directory') return { status: 'skip' };
      if (disk.error === 'invalid_file_type') return { status: 'dir' };
      const code = mapProbeErrorCode(disk.error);
      return {
        status: 'blocked',
        result: { allowed: false, code, reason: disk.message, recoveryInstruction: disk.message },
      };
    }
    if (!markChecked(disk.relPath)) return { status: 'ok' };
    let gate = params.arbiter.checkWriteAllowed({
      runId: params.runId,
      sessionId: params.sessionId,
      repoKey: params.repoKey,
      workspacePath: params.rootDir,
      relPath: disk.relPath,
      fileExists: disk.exists,
      currentDiskHash: disk.hash || undefined,
      expectedReadHash: params.expectedReadHash,
    });
    if (gate.allowed && disk.exists) {
      const dirtyBlock = await checkUnreadGitDirtyGuard({
        arbiter: params.arbiter,
        runId: params.runId,
        sessionId: params.sessionId,
        repoKey: params.repoKey,
        workspacePath: params.rootDir,
        relPath: disk.relPath,
        fileExists: disk.exists,
        currentDiskHash: disk.hash || undefined,
        expectedReadHash: params.expectedReadHash,
        isGitRepo: params.isGitRepo,
      });
      if (dirtyBlock) gate = dirtyBlock;
    }
    if (!gate.allowed) {
      return {
        status: 'blocked',
        result: {
          ...gate,
          allowed: false,
          code: gate.code ?? 'WRITE_BLOCKED',
          reason: gate.recoveryInstruction || gate.reason || 'Write blocked by RepoArbiter.',
        },
      };
    }
    return { status: 'ok', snapshot: { relPath: disk.relPath, exists: disk.exists, hash: disk.hash } };
  };

  for (const target of staticTargets) {
    const outcome = await checkFileTarget(target);
    if (outcome.status === 'skip') continue;
    if (outcome.status === 'blocked') return outcome.result;
    if (outcome.status === 'dir') {
      const expanded = await expandShellDirectoryTarget({
        rootDir: params.rootDir,
        rawTarget: target,
        dataDirCtx: params.dataDirCtx,
        maxFiles: params.maxFiles,
      });
      if (!expanded.ok) {
        return {
          allowed: false,
          code: expanded.code,
          reason: expanded.reason,
          recoveryInstruction: expanded.reason,
        };
      }
      for (const descRelPath of expanded.files) {
        const descOutcome = await checkFileTarget(descRelPath);
        if (descOutcome.status === 'blocked') return descOutcome.result;
        if (descOutcome.status === 'ok' && descOutcome.snapshot) {
          preSnapshots.push(descOutcome.snapshot);
        }
      }
      continue;
    }
    if (outcome.snapshot) preSnapshots.push(outcome.snapshot);
  }

  return { allowed: true, relCwd, staticTargets, preSnapshots };
}

export async function recordShellPostChanges(params: {
  arbiter: RepoArbiter;
  repoKey: string;
  rootDir: string;
  dataDirCtx: ProtectedDataDirContext;
  runId: string;
  sessionId?: string;
  authorLabel?: string;
  taskTitle?: string;
  intentSummary?: string;
  preSnapshots: readonly ShellPreSnapshot[];
}): Promise<void> {
  for (const before of params.preSnapshots) {
    const after = await probeArbiterFile(params.rootDir, before.relPath, params.dataDirCtx);
    if (!after.ok) continue;
    if (after.exists) {
      if (!before.exists || after.hash !== before.hash) {
        params.arbiter.recordFileChange({
          repoKey: params.repoKey,
          workspacePath: params.rootDir,
          relPath: after.relPath,
          prevHash: before.hash,
          nextHash: after.hash,
          authorRunId: params.runId,
          authorSessionId: params.sessionId,
          authorLabel: params.authorLabel,
          taskTitle: params.taskTitle,
          intentSummary: params.intentSummary,
          changedSummary: 'modified via shell',
        });
      }
    } else if (before.exists) {
      params.arbiter.recordFileChange({
        repoKey: params.repoKey,
        workspacePath: params.rootDir,
        relPath: before.relPath,
        prevHash: before.hash,
        nextHash: 'DELETED',
        authorRunId: params.runId,
        authorSessionId: params.sessionId,
        authorLabel: params.authorLabel,
        taskTitle: params.taskTitle,
        intentSummary: params.intentSummary,
        changedSummary: 'deleted via shell',
      });
    }
  }
}

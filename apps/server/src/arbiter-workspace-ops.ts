/**
 * WorkspaceOperations Decorator for RepoArbiter (`arbiter-workspace-ops.ts`).
 * Enforces per-run Intent-CAS, WriteScope, protected hotspots, change ledger recording,
 * and destructive Git command blocking without modifying `workspace-ops.ts`.
 * Author: Tanner
 */
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { MAX_READ_FILE_BYTES, resolveJailedWorkspacePath, type ProtectedDataDirContext } from './workspace-jail.js';
import type {
  ArbiterWriteCheckResult,
  WorkspaceEditInput,
  WorkspaceEditResult,
  WorkspaceFileEntry,
  WorkspaceOperations,
  WorkspaceReadResult,
  WorkspaceShellResult,
  WorkspaceWriteResult,
} from '@osmat/protocol';
import type { NodeWorkspaceOperations } from './workspace-ops.js';
import { computeContentReadToken } from './code-intel-and-edit.js';
import { resolveCanonicalRepoIdentity } from './repo-arbiter-schema.js';
import type { RepoArbiter } from './repo-arbiter.js';

const execFileAsync = promisify(execFile);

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
    const { absPath, relPath } = resolveJailedWorkspacePath(realpathSync(root), path, dataDirCtx);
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
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, status: 403, error: 'workspace_boundary_violation', message } as const;
  }
}

export interface ArbiterWorkspaceOpsOptions {
  arbiter: RepoArbiter;
  runId: string;
  sessionId?: string;
  repoKey: string;
  authorLabel?: string;
  taskTitle?: string;
  intentSummary?: string;
}

export type ArbiterBinaryWriteOutcome<T> =
  | { ok: true; relPath: string; nextHash: string; result: T }
  | { ok: false; relPath: string; code: string; status: number; error: string };

export class ArbiterWorkspaceOps implements WorkspaceOperations {
  readonly rootDir: string;

  constructor(
    private readonly inner: NodeWorkspaceOperations,
    private readonly opts: ArbiterWorkspaceOpsOptions,
  ) {
    this.rootDir = inner.rootDir;
  }

  private resolveLockRelPath(rawPath: string): string {
    try {
      return resolveJailedWorkspacePath(realpathSync(this.rootDir), rawPath, this.inner.protectedDataDirCtx).relPath;
    } catch {
      return rawPath;
    }
  }

  private async checkWrite(path: string, expectedReadHash?: string) {
    const disk = await probeArbiterFile(this.rootDir, path, this.inner.protectedDataDirCtx);
    if (!disk.ok) {
      return {
        allowed: false,
        relPath: path,
        code: disk.error,
        status: disk.status,
        error: disk.message,
        hash: '',
        exists: false,
      };
    }
    let gate = this.opts.arbiter.checkWriteAllowed({
      runId: this.opts.runId,
      sessionId: this.opts.sessionId,
      repoKey: this.opts.repoKey,
      workspacePath: this.rootDir,
      relPath: disk.relPath,
      fileExists: disk.exists,
      currentDiskHash: disk.hash,
      expectedReadHash,
    });
    if (gate.allowed && disk.exists) {
      const dirtyBlock = await checkUnreadGitDirtyGuard({
        arbiter: this.opts.arbiter,
        runId: this.opts.runId,
        sessionId: this.opts.sessionId,
        repoKey: this.opts.repoKey,
        workspacePath: this.rootDir,
        relPath: disk.relPath,
        fileExists: disk.exists,
        currentDiskHash: disk.hash,
        expectedReadHash,
      });
      if (dirtyBlock) gate = dirtyBlock;
    }
    return {
      ...disk,
      allowed: gate.allowed,
      code: gate.code ?? 'WRITE_BLOCKED',
      status: gate.code === 'STALE_READ_CONFLICT' ? 409 : 403,
      error: gate.recoveryInstruction || gate.reason || 'Write blocked by RepoArbiter.',
    };
  }

  async checkBinaryWrite(
    path: string,
  ): Promise<{ allowed: true; relPath: string } | { allowed: false; relPath: string; code: string; status: number; error: string }> {
    const disk = await this.checkWrite(path);
    if (!disk.allowed) {
      return { allowed: false, relPath: disk.relPath, code: disk.code, status: disk.status, error: disk.error };
    }
    return { allowed: true, relPath: disk.relPath };
  }

  async writeBinaryGuarded<T>(params: {
    path: string;
    changedSummary?: string;
    write: () => Promise<{ bytes: Uint8Array; result: T }>;
  }): Promise<ArbiterBinaryWriteOutcome<T>> {
    const lockPath = this.resolveLockRelPath(params.path);
    return this.opts.arbiter.withRepoPathLock(this.opts.repoKey, lockPath, async () => {
      const disk = await this.checkWrite(params.path);
      if (!disk.allowed) {
        return { ok: false, relPath: disk.relPath, code: disk.code, status: disk.status, error: disk.error };
      }

      const { bytes, result } = await params.write();
      const nextHash = computeContentReadToken(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
      this.opts.arbiter.recordFileChange({
        repoKey: this.opts.repoKey,
        workspacePath: this.rootDir,
        relPath: disk.relPath,
        prevHash: disk.hash,
        nextHash,
        authorRunId: this.opts.runId,
        authorSessionId: this.opts.sessionId,
        authorLabel: this.opts.authorLabel,
        taskTitle: this.opts.taskTitle,
        intentSummary: this.opts.intentSummary,
        additions: 0,
        deletions: 0,
        changedSummary: params.changedSummary,
      });
      return { ok: true, relPath: disk.relPath, nextHash, result };
    }, this.rootDir);
  }

  listFiles(subPath?: string, options?: { includeLineCounts?: boolean }): Promise<WorkspaceFileEntry[]> {
    return this.inner.listFiles(subPath, options);
  }

  listFilePaths(subPath?: string): Promise<string[]> {
    return this.inner.listFilePaths(subPath);
  }

  async readFile(params: {
    path: string;
    offsetLine?: number;
    limitLines?: number;
    withHashlines?: boolean;
    forCheckpoint?: boolean;
  }): Promise<WorkspaceReadResult> {
    const res = await this.inner.readFile(params);
    if (res.ok && res.readToken && !params.forCheckpoint) {
      this.opts.arbiter.recordReadSnapshot({
        runId: this.opts.runId,
        repoKey: this.opts.repoKey,
        workspacePath: this.rootDir,
        relPath: res.path,
        readHash: res.readToken,
      });
    }
    return res;
  }

  async writeFile(params: { path: string; content: string; readToken?: string }): Promise<WorkspaceWriteResult> {
    const lockPath = this.resolveLockRelPath(params.path);
    return this.opts.arbiter.withRepoPathLock(this.opts.repoKey, lockPath, async () => {
      const disk = await this.checkWrite(params.path, params.readToken);
      if (!disk.allowed) {
        return {
          ok: false,
          path: disk.relPath,
          bytesWritten: 0,
          created: false,
          lineEnding: 'LF',
          diffStat: { additions: 0, deletions: 0, patch: '' },
          nextReadToken: disk.hash,
          error: disk.error || 'Write blocked by RepoArbiter.',
        };
      }

      const res = await this.inner.writeFile(params);
      if (res.ok) {
        this.opts.arbiter.recordFileChange({
          repoKey: this.opts.repoKey,
          workspacePath: this.rootDir,
          relPath: res.path,
          prevHash: disk.hash,
          nextHash: res.nextReadToken,
          authorRunId: this.opts.runId,
          authorSessionId: this.opts.sessionId,
          authorLabel: this.opts.authorLabel,
          taskTitle: this.opts.taskTitle,
          intentSummary: this.opts.intentSummary,
          additions: res.diffStat.additions,
          deletions: res.diffStat.deletions,
        });
      }
      return res;
    }, this.rootDir);
  }

  async editFile(input: WorkspaceEditInput): Promise<WorkspaceEditResult> {
    const lockPath = this.resolveLockRelPath(input.path);
    return this.opts.arbiter.withRepoPathLock(this.opts.repoKey, lockPath, async () => {
      const disk = await this.checkWrite(input.path, input.readToken);
      if (!disk.allowed) {
        return {
          ok: false,
          path: disk.relPath,
          lineEndingPreserved: 'LF',
          diffStat: { additions: 0, deletions: 0, patch: '' },
          error: disk.error || 'Edit blocked by RepoArbiter.',
        };
      }

      const res = await this.inner.editFile(input);
      if (res.ok) {
        this.opts.arbiter.recordFileChange({
          repoKey: this.opts.repoKey,
          workspacePath: this.rootDir,
          relPath: res.path,
          prevHash: disk.hash,
          nextHash: res.nextReadToken ?? '',
          authorRunId: this.opts.runId,
          authorSessionId: this.opts.sessionId,
          authorLabel: this.opts.authorLabel,
          taskTitle: this.opts.taskTitle,
          intentSummary: this.opts.intentSummary,
          additions: res.diffStat.additions,
          deletions: res.diffStat.deletions,
        });
      }
      return res;
    }, this.rootDir);
  }

  async deleteFile(params: { path: string; readToken?: string }) {
    const lockPath = this.resolveLockRelPath(params.path);
    return this.opts.arbiter.withRepoPathLock(this.opts.repoKey, lockPath, async () => {
      const disk = await this.checkWrite(params.path, params.readToken);
      if (!disk.allowed) {
        return {
          ok: false,
          path: disk.relPath,
          existedBefore: disk.exists,
          beforeContent: '',
          error: disk.error || 'Delete blocked by RepoArbiter.',
        };
      }

      const res = await this.inner.deleteFile(params);
      if (res.ok) {
        this.opts.arbiter.recordFileChange({
          repoKey: this.opts.repoKey,
          workspacePath: this.rootDir,
          relPath: res.path,
          prevHash: disk.hash,
          nextHash: 'DELETED',
          authorRunId: this.opts.runId,
          authorSessionId: this.opts.sessionId,
          authorLabel: this.opts.authorLabel,
          taskTitle: this.opts.taskTitle,
          intentSummary: this.opts.intentSummary,
          additions: 0,
          deletions: res.beforeContent ? res.beforeContent.split('\n').length : 0,
          changedSummary: 'deleted file',
        });
      }
      return res;
    }, this.rootDir);
  }

  readonly shellError = (command: string, cwd?: string): string | undefined => {
    const relCwd = normalizeShellCwd(this.rootDir, cwd);
    const gate = this.opts.arbiter.checkShellCommand({
      runId: this.opts.runId,
      repoKey: this.opts.repoKey,
      command,
      ...(relCwd ? { cwd: relCwd } : {}),
    });
    if (!gate.allowed) return `BLOCKED (${gate.code}): ${gate.recoveryInstruction || gate.reason}`;
  };

  async execShell(params: {
    command: string;
    cwd?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    onOutputDelta?: (stream: 'stdout' | 'stderr', chunk: string) => void;
  }): Promise<WorkspaceShellResult> {
    const msg = this.shellError(params.command, params.cwd);
    if (msg) {
      return {
        ok: false,
        command: params.command,
        exitCode: 126,
        stdout: '',
        stderr: msg,
        truncated: false,
        durationMs: 0,
        timedOut: false,
        treeKilled: false,
        windowsHideApplied: true,
        error: msg,
      };
    }
    return this.inner.execShell(params);
  }
}

function normalizeShellCwd(rootDir: string, rawCwd?: string): string | undefined {
  const trimmed = rawCwd?.trim();
  if (!trimmed) return undefined;
  if (isAbsolute(trimmed) || /^[a-zA-Z]:/.test(trimmed)) {
    try {
      const base = realpathSync(rootDir);
      let target = resolve(trimmed);
      try {
        target = realpathSync(target);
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

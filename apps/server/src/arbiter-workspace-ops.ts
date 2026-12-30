/**
 * WorkspaceOperations Decorator for RepoArbiter (`arbiter-workspace-ops.ts`).
 * Enforces per-run Intent-CAS, WriteScope, protected hotspots, change ledger recording,
 * and destructive Git command blocking without modifying `workspace-ops.ts`.
 * Author: Tanner
 */
import { resolveJailedWorkspacePath } from './workspace-jail.js';
import { extractStaticShellMutatingTargets } from '@osmat/harness';
import type {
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
import {
  checkUnreadGitDirtyGuard,
  collectShellLockPaths,
  formatShellBlockError,
  isTrackedFileDirtyInGit,
  normalizeShellCwd,
  probeArbiterFile,
  recordShellPostChanges,
  runShellPreflight,
  withSortedRepoPathLocks,
  type GuardedShellRunner,
} from './arbiter-shell-helpers.js';
import type { RepoArbiter } from './repo-arbiter.js';

export { checkUnreadGitDirtyGuard, isTrackedFileDirtyInGit, probeArbiterFile };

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
      return resolveJailedWorkspacePath(this.rootDir, rawPath, this.inner.protectedDataDirCtx).relPath;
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

  async readFile(params: Parameters<WorkspaceOperations['readFile']>[0]): Promise<WorkspaceReadResult> {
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

  readonly shellError = async (command: string, cwd?: string): Promise<string | undefined> => {
    const preflight = await runShellPreflight({
      arbiter: this.opts.arbiter,
      runId: this.opts.runId,
      sessionId: this.opts.sessionId,
      repoKey: this.opts.repoKey,
      rootDir: this.rootDir,
      dataDirCtx: this.inner.protectedDataDirCtx,
      command,
      cwd,
    });
    if (!preflight.allowed) return formatShellBlockError(preflight.code, preflight.reason);
  };

  readonly runGuardedShell: GuardedShellRunner = async (params) => {
    const relCwd = normalizeShellCwd(this.rootDir, params.cwd);
    const gate = this.opts.arbiter.checkShellCommand({
      runId: this.opts.runId,
      repoKey: this.opts.repoKey,
      workspacePath: this.rootDir,
      command: params.command,
      ...(relCwd ? { cwd: relCwd } : {}),
    });
    if (!gate.allowed) {
      return params.onBlocked(
        formatShellBlockError(gate.code ?? 'SHELL_BLOCKED', gate.recoveryInstruction || gate.reason || 'Shell command blocked by RepoArbiter.'),
      );
    }

    const staticTargets = extractStaticShellMutatingTargets(params.command, relCwd);
    if (staticTargets.length === 0) {
      return params.execute();
    }

    const lockPlan = await collectShellLockPaths({
      rootDir: this.rootDir,
      staticTargets,
      dataDirCtx: this.inner.protectedDataDirCtx,
    });
    if (!lockPlan.ok) return params.onBlocked(lockPlan.reason);

    return withSortedRepoPathLocks(
      this.opts.arbiter,
      this.opts.repoKey,
      this.rootDir,
      lockPlan.lockPaths,
      async () => {
        const preflight = await runShellPreflight({
          arbiter: this.opts.arbiter,
          runId: this.opts.runId,
          sessionId: this.opts.sessionId,
          repoKey: this.opts.repoKey,
          rootDir: this.rootDir,
          dataDirCtx: this.inner.protectedDataDirCtx,
          command: params.command,
          cwd: params.cwd,
          skipStaticShellCheck: true,
        });
        if (!preflight.allowed) {
          return params.onBlocked(formatShellBlockError(preflight.code, preflight.reason));
        }

        const res = await params.execute();
        await recordShellPostChanges({
          arbiter: this.opts.arbiter,
          repoKey: this.opts.repoKey,
          rootDir: this.rootDir,
          dataDirCtx: this.inner.protectedDataDirCtx,
          runId: this.opts.runId,
          sessionId: this.opts.sessionId,
          authorLabel: this.opts.authorLabel,
          taskTitle: this.opts.taskTitle,
          intentSummary: this.opts.intentSummary,
          preSnapshots: preflight.preSnapshots,
        });
        return res;
      },
    );
  };

  async execShell(params: {
    command: string;
    cwd?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    onOutputDelta?: (stream: 'stdout' | 'stderr', chunk: string) => void;
  }): Promise<WorkspaceShellResult> {
    const blocked = (reason: string): WorkspaceShellResult => ({
      ok: false,
      command: params.command,
      exitCode: 126,
      stdout: '',
      stderr: reason,
      truncated: false,
      durationMs: 0,
      timedOut: false,
      treeKilled: false,
      windowsHideApplied: true,
      error: reason,
    });
    return this.runGuardedShell({
      command: params.command,
      cwd: params.cwd,
      onBlocked: blocked,
      execute: () => this.inner.execShell(params),
    });
  }
}

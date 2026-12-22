/**
 * WorkspaceOperations Decorator for RepoArbiter (`arbiter-workspace-ops.ts`).
 * Enforces per-run Intent-CAS, WriteScope, protected hotspots, change ledger recording,
 * and destructive Git command blocking without modifying `workspace-ops.ts`.
 * Author: Tanner
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import type {
  WorkspaceEditInput,
  WorkspaceEditResult,
  WorkspaceFileEntry,
  WorkspaceOperations,
  WorkspaceReadResult,
  WorkspaceShellResult,
  WorkspaceWriteResult,
} from '@osmat/protocol';
import { normalizeCollabRelPath } from '@osmat/harness';
import { computeContentReadToken } from './code-intel-and-edit.js';
import type { RepoArbiter } from './repo-arbiter.js';

export interface ArbiterWorkspaceOpsOptions {
  arbiter: RepoArbiter;
  runId: string;
  repoKey: string;
  authorLabel?: string;
  taskTitle?: string;
  intentSummary?: string;
}

export class ArbiterWorkspaceOps implements WorkspaceOperations {
  readonly rootDir: string;

  constructor(
    private readonly inner: WorkspaceOperations,
    private readonly opts: ArbiterWorkspaceOpsOptions,
  ) {
    this.rootDir = inner.rootDir;
  }

  private toRelPath(rawPath: string): string {
    const trimmed = (rawPath ?? '').trim();
    if (!trimmed) return '';
    if (isAbsolute(trimmed)) {
      return normalizeCollabRelPath(relative(this.rootDir, trimmed));
    }
    return normalizeCollabRelPath(trimmed);
  }

  private async readDiskHash(relPath: string): Promise<{ exists: boolean; hash?: string }> {
    const abs = resolve(this.rootDir, relPath);
    if (!existsSync(abs)) return { exists: false };
    try {
      const buf = await readFile(abs);
      return { exists: true, hash: computeContentReadToken(buf) };
    } catch {
      return { exists: false };
    }
  }

  listFiles(subPath?: string, options?: { includeLineCounts?: boolean }): Promise<WorkspaceFileEntry[]> {
    return this.inner.listFiles(subPath, options);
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
        relPath: res.path,
        readHash: res.readToken,
      });
    }
    return res;
  }

  async writeFile(params: { path: string; content: string; readToken?: string }): Promise<WorkspaceWriteResult> {
    const relPath = this.toRelPath(params.path);
    return this.opts.arbiter.withRepoPathLock(this.opts.repoKey, relPath, async () => {
      const disk = await this.readDiskHash(relPath);
      const gate = this.opts.arbiter.checkWriteAllowed({
        runId: this.opts.runId,
        repoKey: this.opts.repoKey,
        relPath,
        fileExists: disk.exists,
        currentDiskHash: disk.hash,
        expectedReadHash: params.readToken,
      });
      if (!gate.allowed) {
        return {
          ok: false,
          path: relPath || params.path,
          bytesWritten: 0,
          created: false,
          lineEnding: 'LF',
          diffStat: { additions: 0, deletions: 0, patch: '' },
          nextReadToken: disk.hash ?? '',
          error: gate.recoveryInstruction || gate.reason || 'Write blocked by RepoArbiter.',
        };
      }

      const res = await this.inner.writeFile(params);
      if (res.ok) {
        this.opts.arbiter.recordFileChange({
          repoKey: this.opts.repoKey,
          relPath: res.path,
          prevHash: disk.hash ?? '',
          nextHash: res.nextReadToken,
          authorRunId: this.opts.runId,
          authorLabel: this.opts.authorLabel,
          taskTitle: this.opts.taskTitle,
          intentSummary: this.opts.intentSummary,
          additions: res.diffStat.additions,
          deletions: res.diffStat.deletions,
        });
      }
      return res;
    });
  }

  async editFile(input: WorkspaceEditInput): Promise<WorkspaceEditResult> {
    const relPath = this.toRelPath(input.path);
    return this.opts.arbiter.withRepoPathLock(this.opts.repoKey, relPath, async () => {
      const disk = await this.readDiskHash(relPath);
      const gate = this.opts.arbiter.checkWriteAllowed({
        runId: this.opts.runId,
        repoKey: this.opts.repoKey,
        relPath,
        fileExists: disk.exists,
        currentDiskHash: disk.hash,
        expectedReadHash: input.readToken,
      });
      if (!gate.allowed) {
        return {
          ok: false,
          path: relPath || input.path,
          lineEndingPreserved: 'LF',
          diffStat: { additions: 0, deletions: 0, patch: '' },
          error: gate.recoveryInstruction || gate.reason || 'Edit blocked by RepoArbiter.',
        };
      }

      const res = await this.inner.editFile(input);
      if (res.ok) {
        this.opts.arbiter.recordFileChange({
          repoKey: this.opts.repoKey,
          relPath: res.path,
          prevHash: disk.hash ?? '',
          nextHash: res.nextReadToken ?? '',
          authorRunId: this.opts.runId,
          authorLabel: this.opts.authorLabel,
          taskTitle: this.opts.taskTitle,
          intentSummary: this.opts.intentSummary,
          additions: res.diffStat.additions,
          deletions: res.diffStat.deletions,
        });
      }
      return res;
    });
  }

  async deleteFile(params: { path: string; readToken?: string }) {
    if (!this.inner.deleteFile) {
      return { ok: false, path: params.path, existedBefore: false, beforeContent: '', error: 'deleteFile unsupported.' };
    }
    const relPath = this.toRelPath(params.path);
    return this.opts.arbiter.withRepoPathLock(this.opts.repoKey, relPath, async () => {
      const disk = await this.readDiskHash(relPath);
      const gate = this.opts.arbiter.checkWriteAllowed({
        runId: this.opts.runId,
        repoKey: this.opts.repoKey,
        relPath,
        fileExists: disk.exists,
        currentDiskHash: disk.hash,
        expectedReadHash: params.readToken,
      });
      if (!gate.allowed) {
        return {
          ok: false,
          path: relPath || params.path,
          existedBefore: disk.exists,
          beforeContent: '',
          error: gate.recoveryInstruction || gate.reason || 'Delete blocked by RepoArbiter.',
        };
      }

      const res = await this.inner.deleteFile!(params);
      if (res.ok) {
        this.opts.arbiter.recordFileChange({
          repoKey: this.opts.repoKey,
          relPath: res.path,
          prevHash: disk.hash ?? '',
          nextHash: 'DELETED',
          authorRunId: this.opts.runId,
          authorLabel: this.opts.authorLabel,
          taskTitle: this.opts.taskTitle,
          intentSummary: this.opts.intentSummary,
          additions: 0,
          deletions: res.beforeContent ? res.beforeContent.split('\n').length : 0,
          changedSummary: 'deleted file',
        });
      }
      return res;
    });
  }

  async execShell(params: {
    command: string;
    cwd?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    onOutputDelta?: (stream: 'stdout' | 'stderr', chunk: string) => void;
  }): Promise<WorkspaceShellResult> {
    const gate = this.opts.arbiter.checkShellCommand({
      runId: this.opts.runId,
      repoKey: this.opts.repoKey,
      command: params.command,
    });
    if (!gate.allowed) {
      const msg = gate.recoveryInstruction || gate.reason || 'Command blocked by RepoArbiter.';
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

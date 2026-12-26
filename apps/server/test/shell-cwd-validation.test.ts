/**
 * Osmat — Shell CWD Directory Validation & Workspace-Switch Clamping Regression Suite.
 * Author: Tanner
 */
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { executeInteractiveTerminal } from '../src/production-executors.js';
import { NodeWorkspaceOperations } from '../src/workspace-ops.js';

describe('@osmat/server shell CWD directory validation and prior clamping', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  async function makeDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  describe('NodeWorkspaceOperations.execShell', () => {
    it('returns structured error when cwd is a regular file instead of throwing ENOTDIR', async () => {
      const wsDir = await makeDir('osmat-cwd-工作区 file-');
      await writeFile(join(wsDir, 'note.txt'), 'hello', 'utf8');
      const ops = new NodeWorkspaceOperations(wsDir);

      const res = await ops.execShell({ command: 'echo ok', cwd: 'note.txt' });
      expect(res.ok).toBe(false);
      expect(res.exitCode).toBe(1);
      expect(res.error).toContain('Working directory is not a directory');
    });

    it.skipIf(process.platform === 'win32')(
      'returns structured error when cwd is a symlink to a regular file',
      async () => {
        const wsDir = await makeDir('osmat-cwd-工作区 link-');
        await writeFile(join(wsDir, 'target.txt'), 'hello', 'utf8');
        await symlink(join(wsDir, 'target.txt'), join(wsDir, 'link-to-file'));
        const ops = new NodeWorkspaceOperations(wsDir);

        const res = await ops.execShell({ command: 'echo ok', cwd: 'link-to-file' });
        expect(res.ok).toBe(false);
        expect(res.exitCode).toBe(1);
        expect(res.error).toContain('Working directory is not a directory');
      },
    );

    it('returns clear non-existent directory error instead of misleading spawn ENOENT', async () => {
      const wsDir = await makeDir('osmat-cwd-工作区 missing-');
      const ops = new NodeWorkspaceOperations(wsDir);

      const res = await ops.execShell({ command: 'echo ok', cwd: '不存在 目录' });
      expect(res.ok).toBe(false);
      expect(res.exitCode).toBe(1);
      expect(res.error).toContain('Working directory does not exist');
      expect(res.error).not.toContain('spawn /bin/sh ENOENT');
    });

    it('rejects path traversal outside workspace root', async () => {
      const wsDir = await makeDir('osmat-cwd-工作区 escape-');
      const ops = new NodeWorkspaceOperations(wsDir);

      const res = await ops.execShell({ command: 'echo ok', cwd: '../' });
      expect(res.ok).toBe(false);
      expect(res.exitCode).toBe(1);
      expect(res.error).toContain('WorkspaceBoundaryError');
    });

    it('executes commands in a valid subdirectory containing Chinese characters and spaces', async () => {
      const wsDir = await makeDir('osmat-cwd-工作区 valid-');
      const subName = '子目录 测试';
      await mkdir(join(wsDir, subName), { recursive: true });
      const ops = new NodeWorkspaceOperations(wsDir);

      const cmd = process.platform === 'win32' ? '(Get-Location).Path' : 'pwd';
      const res = await ops.execShell({ command: cmd, cwd: subName });
      expect(res.ok).toBe(true);
      expect(res.exitCode).toBe(0);
      expect(res.stdout.trim()).toBe(await realpath(join(wsDir, subName)));
    });
  });

  describe('executeInteractiveTerminal', () => {
    it('clamps regular file cwd to workspace root without throwing synchronous ENOTDIR', async () => {
      const wsDir = await realpath(await makeDir('osmat-term-工作区 file-'));
      await writeFile(join(wsDir, 'readme.txt'), 'content', 'utf8');
      const sessionCwds = new Map<string, string>();

      const res = await executeInteractiveTerminal(
        { engine: 'host-shell', command: 'echo clamped-file', cwd: 'readme.txt', sessionId: 'sess-file' },
        { workspace: { rootDir: wsDir }, sessionCwds, skipAdbProbe: true },
      );
      expect(res.ok).toBe(true);
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain('clamped-file');
      expect(res.cwd).toBe(wsDir);
    });

    it.skipIf(process.platform === 'win32')(
      'clamps symlink-to-file cwd to workspace root without throwing ENOTDIR',
      async () => {
        const wsDir = await realpath(await makeDir('osmat-term-工作区 symlink-'));
        await writeFile(join(wsDir, 'target.txt'), 'content', 'utf8');
        await symlink(join(wsDir, 'target.txt'), join(wsDir, 'file-link'));
        const sessionCwds = new Map<string, string>();

        const res = await executeInteractiveTerminal(
          { engine: 'host-shell', command: 'echo clamped-link', cwd: 'file-link', sessionId: 'sess-link' },
          { workspace: { rootDir: wsDir }, sessionCwds, skipAdbProbe: true },
        );
        expect(res.ok).toBe(true);
        expect(res.exitCode).toBe(0);
        expect(res.stdout).toContain('clamped-link');
        expect(res.cwd).toBe(wsDir);
      },
    );

    it('clamps missing cwd to workspace root and executes normally', async () => {
      const wsDir = await realpath(await makeDir('osmat-term-工作区 missing-'));
      const sessionCwds = new Map<string, string>();

      const res = await executeInteractiveTerminal(
        { engine: 'host-shell', command: 'echo clamped-missing', cwd: '不存在 目录', sessionId: 'sess-missing' },
        { workspace: { rootDir: wsDir }, sessionCwds, skipAdbProbe: true },
      );
      expect(res.ok).toBe(true);
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain('clamped-missing');
      expect(res.cwd).toBe(wsDir);
    });

    it('preserves relative cwd after switching workspaces on the same session', async () => {
      const wsA = await realpath(await makeDir('osmat-term-工作区 A-'));
      const wsB = await realpath(await makeDir('osmat-term-工作区 B-'));
      const subA = join(wsA, '子目录 A');
      const srcB = join(wsB, 'src');
      await mkdir(subA, { recursive: true });
      await mkdir(srcB, { recursive: true });
      const sessionCwds = new Map<string, string>();

      const first = await executeInteractiveTerminal(
        { engine: 'host-shell', command: 'echo in-a', cwd: '子目录 A', sessionId: 'sess-switch' },
        { workspace: { rootDir: wsA }, sessionCwds, skipAdbProbe: true },
      );
      expect(first.ok).toBe(true);
      expect(first.cwd).toBe(subA);

      const second = await executeInteractiveTerminal(
        { engine: 'host-shell', command: 'echo in-b-src', cwd: 'src', sessionId: 'sess-switch' },
        { workspace: { rootDir: wsB }, sessionCwds, skipAdbProbe: true },
      );
      expect(second.ok).toBe(true);
      expect(second.exitCode).toBe(0);
      expect(second.stdout).toContain('in-b-src');
      expect(second.cwd).toBe(srcB);
    });
  });
});

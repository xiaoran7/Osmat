import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createServerHostToolHandlers, executeInteractiveTerminal } from '../src/production-executors.js';
import {
  isPathIgnoredByPolicy,
  loadWorkspaceIgnorePolicy,
  parseOsmatIgnoreContent,
} from '../src/workspace-ignore.js';
import { createProtectedDataDirContext, resolveJailedWorkspacePath } from '../src/workspace-jail.js';
import { NodeWorkspaceOperations } from '../src/workspace-ops.js';
import { copyWorktreeIncludes } from '../src/worktree-git-helpers.js';

const tempDirs: string[] = [];

function makeTempWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'osmat-ignore-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      chmodSync(join(dir, '.osmatignore'), 0o644);
    } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('workspace-ignore policy engine', () => {
  it('supports gitignore syntax: comments, blank lines, negation, root-anchored, dir-only, *, **, ?, and char classes', () => {
    const parsed = parseOsmatIgnoreContent([
      '# Secrets & generated output',
      '',
      '.env*',
      '!.env.example',
      '/root-secret.txt',
      'generated/',
      'secrets/**',
      '!secrets/public.txt',
      'logs/app-?.log',
      'apps/**.json',
      'packages/**/*.json',
      'tmp/[a-c]*.dat',
      'tmp/[!x]only.bin',
    ].join('\n'));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const policy = { status: 'loaded' as const, signature: 'test', rules: parsed.rules };
    expect(isPathIgnoredByPolicy(policy, '.env')).toBe(true);
    expect(isPathIgnoredByPolicy(policy, 'apps/server/.env.local')).toBe(true);
    expect(isPathIgnoredByPolicy(policy, '.env.example')).toBe(false);
    expect(isPathIgnoredByPolicy(policy, 'root-secret.txt')).toBe(true);
    expect(isPathIgnoredByPolicy(policy, 'nested/root-secret.txt')).toBe(false);
    expect(isPathIgnoredByPolicy(policy, 'generated', true)).toBe(true);
    expect(isPathIgnoredByPolicy(policy, 'generated', false)).toBe(false);
    expect(isPathIgnoredByPolicy(policy, 'generated/out.js')).toBe(true);
    expect(isPathIgnoredByPolicy(policy, 'secrets/key.pem')).toBe(true);
    expect(isPathIgnoredByPolicy(policy, 'secrets/nested/a.key')).toBe(true);
    expect(isPathIgnoredByPolicy(policy, 'secrets/public.txt')).toBe(false);
    expect(isPathIgnoredByPolicy(policy, 'apps/meta.json')).toBe(true);
    expect(isPathIgnoredByPolicy(policy, 'apps/server/package.json')).toBe(false);
    expect(isPathIgnoredByPolicy(policy, 'packages/meta.json')).toBe(true);
    expect(isPathIgnoredByPolicy(policy, 'packages/core/package.json')).toBe(true);
    expect(isPathIgnoredByPolicy(policy, 'logs/app-1.log')).toBe(true);
    expect(isPathIgnoredByPolicy(policy, 'logs/app-12.log')).toBe(false);
    expect(isPathIgnoredByPolicy(policy, 'tmp/b123.dat')).toBe(true);
    expect(isPathIgnoredByPolicy(policy, 'tmp/z123.dat')).toBe(false);
    expect(isPathIgnoredByPolicy(policy, 'tmp/yonly.bin')).toBe(true);
    expect(isPathIgnoredByPolicy(policy, 'tmp/xonly.bin')).toBe(false);
  });

  it('fails closed on malformed, binary, non-regular, or unreadable .osmatignore', async () => {
    const root = makeTempWorkspace();
    writeFileSync(join(root, 'src.ts'), 'export const ok = 1;\n');
    const ops = new NodeWorkspaceOperations(root);

    // Malformed unclosed character class
    writeFileSync(join(root, '.osmatignore'), '[unclosed\n');
    const readMalformed = await ops.readFile({ path: 'src.ts' });
    expect(readMalformed.ok).toBe(false);
    expect(readMalformed.error).toMatch(/WorkspaceIgnoreError/i);
    await expect(ops.listFilePaths()).rejects.toThrow(/WorkspaceIgnoreError/i);

    const shellMalformed = await ops.execShell({ command: 'echo ok' });
    expect(shellMalformed.ok).toBe(false);
    expect(shellMalformed.exitCode).toBe(126);
    expect(shellMalformed.error).toMatch(/WorkspaceIgnoreError/i);

    // Trailing unescaped backslash
    writeFileSync(join(root, '.osmatignore'), 'bad\\\n');
    const future = new Date(Date.now() + 5_000);
    utimesSync(join(root, '.osmatignore'), future, future);
    expect(loadWorkspaceIgnorePolicy(ops.rootDir).status).toBe('invalid');

    // Unreadable .osmatignore (POSIX chmod 000, skipped if running as root)
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      writeFileSync(join(root, '.osmatignore'), '.env*\n');
      const future2 = new Date(Date.now() + 10_000);
      utimesSync(join(root, '.osmatignore'), future2, future2);
      chmodSync(join(root, '.osmatignore'), 0o000);
      const readUnreadable = await ops.readFile({ path: 'src.ts' });
      expect(readUnreadable.ok).toBe(false);
      expect(readUnreadable.error).toMatch(/WorkspaceIgnoreError/i);
      chmodSync(join(root, '.osmatignore'), 0o644);
    }
  });

  it('reloads .osmatignore on mtime/size changes and invalidates listFilePaths cache', async () => {
    const root = makeTempWorkspace();
    writeFileSync(join(root, 'a.ts'), 'export const a = 1;\n');
    writeFileSync(join(root, 'secret.txt'), 'TOP_SECRET\n');
    writeFileSync(join(root, '.osmatignore'), 'generated/\n');
    const ops = new NodeWorkspaceOperations(root);

    const before = await ops.listFilePaths();
    expect(before).toContain('secret.txt');

    // Update .osmatignore outside the agent with a bumped mtime
    writeFileSync(join(root, '.osmatignore'), 'generated/\nsecret.txt\n');
    const bumped = new Date(Date.now() + 5_000);
    utimesSync(join(root, '.osmatignore'), bumped, bumped);

    const after = await ops.listFilePaths();
    expect(after).not.toContain('secret.txt');
    expect(after).toContain('a.ts');
  });

  it('self-protects .osmatignore from writeFile, editFile, deleteFile, and shell mutations', async () => {
    const root = makeTempWorkspace();
    writeFileSync(join(root, '.osmatignore'), '.env*\n');
    const ops = new NodeWorkspaceOperations(root);

    // Reading .osmatignore is allowed when not self-ignored
    const readRes = await ops.readFile({ path: '.osmatignore' });
    expect(readRes.ok).toBe(true);

    const writeRes = await ops.writeFile({ path: '.osmatignore', content: '' });
    expect(writeRes.ok).toBe(false);
    expect(writeRes.error).toMatch(/self-protected/i);

    const editRes = await ops.editFile({ path: '.osmatignore', oldText: '.env*', newText: '' });
    expect(editRes.ok).toBe(false);
    expect(editRes.error).toMatch(/self-protected/i);

    const deleteRes = await ops.deleteFile('.osmatignore');
    expect(deleteRes.ok).toBe(false);
    expect(deleteRes.error).toMatch(/self-protected/i);

    const redirRes = await ops.execShell({ command: 'echo "" > .osmatignore' });
    expect(redirRes.ok).toBe(false);
    expect(redirRes.exitCode).toBe(126);
    expect(redirRes.error).toMatch(/self-protected/i);

    const rmRes = await ops.execShell({ command: 'rm .osmatignore' });
    expect(rmRes.ok).toBe(false);
    expect(rmRes.exitCode).toBe(126);
    expect(rmRes.error).toMatch(/self-protected/i);
  });

  it('blocks symlink bypasses pointing to ignored files and allows worktreeinclude opt-out', async () => {
    const root = makeTempWorkspace();
    mkdirSync(join(root, 'secrets'), { recursive: true });
    writeFileSync(join(root, '.osmatignore'), '.env*\nsecrets/**\n');
    writeFileSync(join(root, '.env'), 'API_KEY=supersecret\n');
    writeFileSync(join(root, 'secrets', 'key.pem'), 'PRIVATE_KEY\n');
    symlinkSync(join(root, 'secrets', 'key.pem'), join(root, 'innocent-link.txt'));
    symlinkSync(join(root, '.osmatignore'), join(root, 'ignore-link.txt'));

    const ops = new NodeWorkspaceOperations(root);
    const linkRead = await ops.readFile({ path: 'innocent-link.txt' });
    expect(linkRead.ok).toBe(false);
    expect(linkRead.error).toMatch(/WorkspaceIgnoreError/i);

    const ignoreLinkWrite = await ops.writeFile({ path: 'ignore-link.txt', content: '' });
    expect(ignoreLinkWrite.ok).toBe(false);
    expect(ignoreLinkWrite.error).toMatch(/self-protected/i);

    const shellSymlink = await ops.execShell({ command: 'cat innocent-link.txt' });
    expect(shellSymlink.ok).toBe(false);
    expect(shellSymlink.exitCode).toBe(126);

    // Internal caller opt-out via resolveJailedWorkspacePath + copyWorktreeIncludes
    const dataDirCtx = createProtectedDataDirContext();
    expect(() => resolveJailedWorkspacePath(ops.rootDir, '.env', dataDirCtx)).toThrow(/WorkspaceIgnoreError/i);
    expect(resolveJailedWorkspacePath(ops.rootDir, '.env', dataDirCtx, false, { enforceIgnore: false }).relPath).toBe('.env');

    const wtDir = makeTempWorkspace();
    const copied = copyWorktreeIncludes(root, wtDir);
    expect(copied).toContain('.env');
  });

  it('enforces .osmatignore across file, search, outline, symbol, and shell/terminal tools', async () => {
    const root = makeTempWorkspace();
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, 'secrets'), { recursive: true });
    mkdirSync(join(root, 'generated'), { recursive: true });
    writeFileSync(join(root, '.osmatignore'), '.env*\nsecrets/**\ngenerated/\n');
    writeFileSync(join(root, '.env'), 'SECRET_TOKEN=needle123\n');
    writeFileSync(join(root, 'secrets', 'vault.ts'), 'export function secretNeedleFn() { return "needle123"; }\n');
    writeFileSync(join(root, 'generated', 'bundle.ts'), 'export function generatedNeedleFn() { return "needle123"; }\n');
    writeFileSync(join(root, 'src', 'app.ts'), 'export function publicNeedleFn() { return "needle123"; }\n');

    const ops = new NodeWorkspaceOperations(root);
    const handlers = createServerHostToolHandlers({ workspace: ops });

    // Direct file operations
    expect((await ops.readFile({ path: '.env' })).ok).toBe(false);
    expect((await ops.writeFile({ path: 'secrets/new.txt', content: 'x' })).ok).toBe(false);
    expect((await ops.editFile({ path: 'secrets/vault.ts', oldText: 'needle123', newText: 'x' })).ok).toBe(false);
    expect((await ops.deleteFile('secrets/vault.ts')).ok).toBe(false);
    expect((await ops.readFile({ path: 'src/app.ts' })).ok).toBe(true);

    // Listings & directory pruning
    const paths = await ops.listFilePaths();
    expect(paths).toContain('src/app.ts');
    expect(paths).not.toContain('.env');
    expect(paths).not.toContain('secrets/vault.ts');
    expect(paths).not.toContain('generated/bundle.ts');

    // globFiles
    const globRes = await handlers.globFiles!({ pattern: '**/*' });
    expect(globRes.files).toContain('src/app.ts');
    expect(globRes.files).not.toContain('.env');
    expect(globRes.files).not.toContain('secrets/vault.ts');
    expect(globRes.files).not.toContain('generated/bundle.ts');

    // grepSearch
    const grepRes = await handlers.grepSearch!({ query: 'needle123' });
    expect(grepRes.matches.map((m) => m.path)).toEqual(['src/app.ts']);

    // codeOutline
    const outlineBlocked = await handlers.codeOutline!({ path: 'secrets/vault.ts' });
    expect(outlineBlocked.ok).toBe(false);
    expect(outlineBlocked.error).toMatch(/WorkspaceIgnoreError/i);
    const outlineAllowed = await handlers.codeOutline!({ path: 'src/app.ts' });
    expect(outlineAllowed.ok).toBe(true);

    // symbolSearch
    const symRes = await handlers.symbolSearch!({ query: 'NeedleFn' });
    expect(symRes.ok).toBe(true);
    expect(symRes.hits.map((h) => h.path)).toEqual(['src/app.ts']);

    // execShell
    const shellBlocked = await ops.execShell({ command: 'cat .env' });
    expect(shellBlocked.ok).toBe(false);
    expect(shellBlocked.exitCode).toBe(126);
    expect(shellBlocked.error).toMatch(/WorkspaceIgnoreError/i);

    const shellAllowed = await ops.execShell({ command: 'cat src/app.ts' });
    expect(shellAllowed.ok).toBe(true);
    expect(shellAllowed.stdout).toContain('publicNeedleFn');

    // executeInteractiveTerminal
    const sessionCwds = new Map<string, string>();
    const termBlocked = await executeInteractiveTerminal(
      { engine: 'host-shell', command: 'head secrets/vault.ts', sessionId: 's1' },
      { workspace: ops, sessionCwds },
    );
    expect(termBlocked.ok).toBe(false);
    expect(termBlocked.exitCode).toBe(126);
    expect(termBlocked.stderr).toMatch(/WorkspaceIgnoreError/i);

    const termAllowed = await executeInteractiveTerminal(
      { engine: 'host-shell', command: 'echo hello-osmat', sessionId: 's1' },
      { workspace: ops, sessionCwds },
    );
    expect(termAllowed.ok).toBe(true);
    expect(termAllowed.stdout).toContain('hello-osmat');
  });
});

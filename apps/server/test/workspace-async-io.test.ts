/**
 * Async Workspace Browser & Git Diff I/O Regression Suite (`workspace-async-io.test.ts`).
 * Verifies:
 * 1. Event-loop yields during 400-file recursive listing and 60-untracked-file diff (timer ticks + HTTP health stay responsive).
 * 2. Zero synchronous `node:fs` calls remain in hot workspace browser and git diff functions.
 * 3. Security boundaries, symlink containment, binary handling, deterministic ordering, and truncation limits remain intact.
 * Author: Tanner
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { RegisteredWorkspaceBrowser } from '../src/workspace-browser.js';
import { collectWorkspaceGitDiff } from '../src/workspace-git-diff.js';

const SERVER_SRC_DIR = resolve(import.meta.dirname, '../src');

describe('Async workspace browser & git diff I/O', () => {
  const servers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.shutdown();
    while (tempDirs.length > 0) {
      try {
        rmSync(tempDirs.pop()!, { recursive: true, force: true });
      } catch {
        /* ignore cleanup race */
      }
    }
  });

  function makeTemp(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function createBenchmarkWorkspace(): string {
    const dir = makeTemp('osmat-async-bench-');
    execFileSync('git', ['init'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'tanner@example.com'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Tanner'], { cwd: dir, windowsHide: true });

    // 10 * 6 * 7 = 420 nested files across 3 levels
    for (let d = 0; d < 10; d += 1) {
      for (let s = 0; s < 6; s += 1) {
        const sub = join(dir, `pkg-${String(d).padStart(2, '0')}`, `mod-${s}`);
        mkdirSync(sub, { recursive: true });
        for (let f = 0; f < 7; f += 1) {
          writeFileSync(join(sub, `file-${f}.ts`), `export const n_${d}_${s}_${f} = ${f};\n`, 'utf8');
        }
      }
    }
    execFileSync('git', ['add', '.'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'seed'], { cwd: dir, windowsHide: true });

    // 60 untracked 48 KiB files
    const untrackedDir = join(dir, 'untracked');
    mkdirSync(untrackedDir, { recursive: true });
    const payload = 'export const line = "0123456789abcdef0123456789abcdef";\n'.repeat(900).slice(0, 48 * 1024);
    for (let i = 0; i < 60; i += 1) {
      writeFileSync(join(untrackedDir, `u-${String(i).padStart(2, '0')}.ts`), payload, 'utf8');
    }
    return dir;
  }

  it('yields to the event loop and keeps concurrent ticks and /v1/health responsive during 400-file listing and 60-file diff', async () => {
    const wsDir = createBenchmarkWorkspace();
    const srv = createOsmatServer({ port: 0, workspaceDir: wsDir, skipAdbProbe: true });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // Verify listWorkspaceFiles yields before resolving (would be 0 ticks if synchronous)
    let ticksDuringList = 0;
    let listingDone = false;
    const tickLoopList = new Promise<void>((done) => {
      const pump = () => {
        if (listingDone) {
          done();
          return;
        }
        ticksDuringList += 1;
        setImmediate(pump);
      };
      setImmediate(pump);
    });

    const histogram = monitorEventLoopDelay({ resolution: 1 });
    histogram.enable();

    const listPromise = srv.workspaceBrowser.listWorkspaceFiles(wsDir, undefined, true).finally(() => {
      listingDone = true;
    });
    const healthDuringList = await fetch(`${url}/v1/health`);
    const [listRes] = await Promise.all([listPromise, tickLoopList]);

    expect(healthDuringList.status).toBe(200);
    expect(listRes.ok).toBe(true);
    expect(listRes.files.length).toBe(400);
    expect(ticksDuringList).toBeGreaterThan(0);

    // Verify collectWorkspaceGitDiff yields before resolving and keeps /v1/health responsive
    let ticksDuringDiff = 0;
    let diffDone = false;
    const tickLoopDiff = new Promise<void>((done) => {
      const pump = () => {
        if (diffDone) {
          done();
          return;
        }
        ticksDuringDiff += 1;
        setImmediate(pump);
      };
      setImmediate(pump);
    });

    const diffPromise = collectWorkspaceGitDiff(wsDir).finally(() => {
      diffDone = true;
    });
    const healthDuringDiff = await fetch(`${url}/v1/health`);
    const [diffRes] = await Promise.all([diffPromise, tickLoopDiff]);

    histogram.disable();

    expect(healthDuringDiff.status).toBe(200);
    expect(diffRes.ok).toBe(true);
    expect(diffRes.isGitRepo).toBe(true);
    expect(diffRes.files.length).toBe(60);
    expect(ticksDuringDiff).toBeGreaterThan(0);

    const p99Ms = histogram.percentile(99) / 1e6;
    expect(p99Ms).toBeLessThan(20);
  });

  it('contains zero synchronous node:fs calls in hot workspace browser and git diff functions', () => {
    const gitDiffSrc = readFileSync(join(SERVER_SRC_DIR, 'workspace-git-diff.ts'), 'utf8');
    expect(gitDiffSrc).not.toMatch(/from\s+['"]node:fs['"]/);
    expect(gitDiffSrc).not.toMatch(/\b(?:exists|stat|realpath|open|read|close|readdir|readFile)Sync\s*\(/);

    const browserSrc = readFileSync(join(SERVER_SRC_DIR, 'workspace-browser.ts'), 'utf8');
    const extractBody = (sig: string): string => {
      const idx = browserSrc.indexOf(sig);
      expect(idx, `Missing signature: ${sig}`).toBeGreaterThan(-1);
      const braceStart = browserSrc.indexOf('{', idx);
      let depth = 0;
      for (let i = braceStart; i < browserSrc.length; i += 1) {
        const ch = browserSrc[i];
        if (ch === '{') depth += 1;
        else if (ch === '}') {
          depth -= 1;
          if (depth === 0) return browserSrc.slice(braceStart, i + 1);
        }
      }
      throw new Error(`Unclosed block for ${sig}`);
    };

    const hotSignatures = [
      'async function readFastGitHeadAndOrigin(',
      'public async listWorkspaces(',
      'public async resolveRegisteredWorkspacePathAsync(',
      'public async browseDirectory(',
      'public async listWorkspaceFiles(',
      'public async readWorkspaceFilePreview(',
    ];
    for (const sig of hotSignatures) {
      const body = extractBody(sig);
      expect(body, `Sync fs call found in ${sig}`).not.toMatch(
        /\b(?:exists|stat|realpath|open|read|close|readdir|readFile)Sync\s*\(/,
      );
    }
  });

  it('preserves deterministic ordering, symlink containment, protectedDataDir filtering, binary handling, and truncation limits', async () => {
    const wsDir = makeTemp('osmat-async-parity-ws-');
    const outsideDir = makeTemp('osmat-async-parity-out-');
    const dataDir = join(wsDir, 'state-secret');
    mkdirSync(join(wsDir, 'b-dir', 'nested'), { recursive: true });
    mkdirSync(join(wsDir, 'a-dir'), { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(wsDir, 'z-file.txt'), 'hello\n', 'utf8');
    writeFileSync(join(wsDir, 'a-file.txt'), 'world\n', 'utf8');
    writeFileSync(join(wsDir, 'large.txt'), 'A'.repeat(70 * 1024), 'utf8');
    writeFileSync(join(wsDir, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    writeFileSync(join(dataDir, 'token.json'), '{"secret":1}\n', 'utf8');
    writeFileSync(join(outsideDir, 'outside.txt'), 'OUTSIDE_SECRET\n', 'utf8');

    try {
      symlinkSync(join(outsideDir, 'outside.txt'), join(wsDir, 'escape-link.txt'));
      symlinkSync(join(dataDir, 'token.json'), join(wsDir, 'data-link.json'));
    } catch {
      /* symlink creation may be restricted on some Windows environments */
    }

    const browser = new RegisteredWorkspaceBrowser({ defaultWorkspaceRoot: wsDir, dataDir });

    // browseDirectory excludes protectedDataDir and sorts entries
    const browsed = await browser.browseDirectory(wsDir);
    expect(browsed.ok).toBe(true);
    const dirNames = browsed.entries.map((e) => e.name);
    expect(dirNames).toEqual(['a-dir', 'b-dir']);
    expect(browsed.entries.find((e) => e.name === 'b-dir')?.hasChildren).toBe(true);
    expect(browsed.entries.find((e) => e.name === 'a-dir')?.hasChildren).toBe(false);

    // listWorkspaceFiles returns dirs before files in deterministic order and excludes protectedDataDir & escaping symlinks
    const listed = await browser.listWorkspaceFiles(wsDir, undefined, true);
    expect(listed.ok).toBe(true);
    const relPaths = listed.files.map((f) => f.path);
    expect(relPaths.slice(0, 2)).toEqual(['a-dir', 'b-dir']);
    expect(relPaths).toContain('a-file.txt');
    expect(relPaths).toContain('z-file.txt');
    expect(relPaths.some((p) => p.includes('state-secret') || p.includes('outside') || p.includes('escape-link') || p.includes('data-link'))).toBe(false);

    // readWorkspaceFilePreview enforces truncation, binary 415, and symlink/protectedDataDir 403
    const largePrev = await browser.readWorkspaceFilePreview(wsDir, 'large.txt');
    expect(largePrev.ok).toBe(true);
    expect(largePrev.status).toBe(200);
    expect(largePrev.truncated).toBe(true);
    expect(largePrev.content).toContain('(已截断)');

    const binPrev = await browser.readWorkspaceFilePreview(wsDir, 'bin.dat');
    expect(binPrev.ok).toBe(false);
    expect(binPrev.status).toBe(415);

    const escapePrev = await browser.readWorkspaceFilePreview(wsDir, 'escape-link.txt');
    expect(escapePrev.ok).toBe(false);
    expect(escapePrev.status).toBe(403);

    const dataPrev = await browser.readWorkspaceFilePreview(wsDir, 'data-link.json');
    expect(dataPrev.ok).toBe(false);
    expect(dataPrev.status).toBe(403);

    // collectWorkspaceGitDiff handles >60 untracked files, binary untracked, >48 KiB truncation, and escaping symlinks
    execFileSync('git', ['init'], { cwd: wsDir, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'tanner@example.com'], { cwd: wsDir, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Tanner'], { cwd: wsDir, windowsHide: true });
    writeFileSync(join(wsDir, 'init.txt'), 'init\n', 'utf8');
    execFileSync('git', ['add', 'init.txt'], { cwd: wsDir, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: wsDir, windowsHide: true });

    for (let i = 0; i < 65; i += 1) {
      writeFileSync(join(wsDir, `extra-${String(i).padStart(2, '0')}.txt`), `line ${i}\n`, 'utf8');
    }

    const diff = await collectWorkspaceGitDiff(wsDir);
    expect(diff.ok).toBe(true);
    expect(diff.isGitRepo).toBe(true);
    expect(diff.files.length).toBe(60);
    expect(diff.truncatedFiles).toBeGreaterThan(0);
    expect(diff.files.some((f) => f.filePath === 'escape-link.txt')).toBe(false);

    // End-to-end HTTP routes work cleanly
    const srv = createOsmatServer({ port: 0, workspaceDir: wsDir, dataDir, skipAdbProbe: true });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const [wsRes, browseRes, filesRes, previewRes, diffHttpRes] = await Promise.all([
      fetch(`${url}/v1/workspaces`),
      fetch(`${url}/v1/workspaces/browse?path=${encodeURIComponent(wsDir)}`),
      fetch(`${url}/v1/workspaces/files?recursive=1`),
      fetch(`${url}/v1/workspaces/files?readFile=a-file.txt`),
      fetch(`${url}/v1/workspaces/diff`),
    ]);
    expect(wsRes.status).toBe(200);
    expect(browseRes.status).toBe(200);
    expect(filesRes.status).toBe(200);
    expect(previewRes.status).toBe(200);
    expect(diffHttpRes.status).toBe(200);
  });
});

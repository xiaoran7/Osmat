import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createOsmatServer } from '../src/index.js';
import { RegisteredWorkspaceBrowser } from '../src/workspace-browser.js';
import { runnerWorkspaceId } from '../src/local-runner-merge.js';

// Pause real fs calls at the deletion boundary, without depending on disk timings.
let beforeStat: ((file: string) => Promise<void>) | undefined;
let beforeOpen: ((file: string) => Promise<void>) | undefined;
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return {
    ...fs,
    async stat(path: string, ...args: unknown[]) {
      await beforeStat?.(path);
      return fs.stat(path, ...args);
    },
    async open(path: string, flags: string, mode?: number) {
      await beforeOpen?.(path);
      return fs.open(path, flags, mode);
    },
  };
});

it('serves health before listing and diff finish, keeps order and handles deletion before stat/open', async () => {
  const root = mkdtempSync(join(tmpdir(), 'osmat-io-'));
  const ws = join(root, 'repo');
  mkdirSync(ws);
  const server = createOsmatServer({ workspaceDir: ws, dataDir: join(root, 'data'), skipAdbProbe: true, port: 0 });
  try {
    const { url } = await server.start(0, '127.0.0.1');
    execFileSync('git', ['init', '-q'], { cwd: ws, windowsHide: true });
    const files = ['z.txt', 'gone.txt', 'a.txt', 'b.txt'];
    for (const name of files) writeFileSync(join(ws, name), name);
    for (const endpoint of ['files?recursive=1', 'diff']) {
      const started = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const pause = async (file: string) => {
        if (basename(file) === 'a.txt') {
          started.resolve();
          await resume.promise;
        }
        if (basename(file) === 'gone.txt') rmSync(file);
      };
      if (endpoint === 'diff') beforeOpen = pause;
      else beforeStat = pause;
      let finished = false;
      const task = fetch(url + '/v1/workspaces/' + endpoint).finally(() => { finished = true; });
      try {
        await Promise.race([started.promise, task]);
        expect((await fetch(url + '/v1/health')).status).toBe(200);
        expect(finished).toBe(false);
      } finally {
        resume.resolve();
      }
      const result = await (await task).json();
      expect(result.files.map((f: { path?: string; filePath?: string }) => f.path ?? f.filePath))
        .toEqual(['a.txt', 'b.txt', 'z.txt']);
      beforeStat = beforeOpen = undefined;
      writeFileSync(join(ws, 'gone.txt'), 'gone');
    }
    beforeOpen = async file => { if (basename(file) === 'gone.txt') rmSync(file); };
    const preview = await fetch(url + '/v1/workspaces/files?readFile=gone.txt');
    expect(preview.status).toBe(404);
    expect(await preview.json()).toMatchObject({ error: 'not_found' });
  } finally {
    beforeStat = beforeOpen = undefined;
    await server.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});

it('protects aliases, rejects relative paths and isolates workspace snapshots', async () => {
  const root = mkdtempSync(join(tmpdir(), 'osmat-path-'));
  try {
    const dataDir = join(root, 'data');
    mkdirSync(dataDir);
    const browser = new RegisteredWorkspaceBrowser({ defaultWorkspaceRoot: root, dataDir });
    const alias = join(root, 'alias');
    symlinkSync(dataDir, alias, 'junction');
    expect((await browser.browseDirectory(alias)).error).toBe('forbidden_workspace_path');
    expect((await browser.selectWorkspaceDetailed(join(alias, 'child'))).error).toBe('forbidden_workspace_path');
    expect((await browser.selectWorkspaceDetailed('./missing')).error).toBe('invalid_workspace_path');
    expect((await browser.browseDirectory(join(root, 'gone'))).ok).toBe(false);
    const lower = await browser.selectWorkspace(join(root, 'app'));
    const upper = await browser.selectWorkspace(join(root, 'App'));
    expect(lower && upper && lower.id === upper.id).toBe(process.platform === 'win32');
    const snapshot = browser.getWorkspacesSnapshot();
    snapshot[0]!.label = 'modified';
    expect((await browser.listWorkspaces())[0]!.label).not.toBe('modified');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('matches Runner workspace IDs across Windows path formats', () => {
  expect(runnerWorkspaceId('C:\\dev\\My-app\\')).toBe(runnerWorkspaceId('c:/dev/My-app'));
  expect(runnerWorkspaceId('C:/dev/My-app')).toBe('ws-My-app-6727ec16f3c6315b');
});

it('resolves symlinked workspaces live after retargeting or removing targets', async () => {
  const root = mkdtempSync(join(tmpdir(), 'osmat-symlink-live-'));
  try {
    const defaultWs = join(root, 'default-ws');
    const realA = join(root, 'real-a');
    const subA = join(realA, 'sub');
    const realB = join(root, 'real-b');
    const subB = join(realB, 'sub');
    const wsLink = join(root, 'ws-link');
    mkdirSync(defaultWs);
    mkdirSync(subA, { recursive: true });
    mkdirSync(subB, { recursive: true });
    symlinkSync(realA, wsLink, 'junction');

    const browser = new RegisteredWorkspaceBrowser({ defaultWorkspaceRoot: defaultWs });
    expect(await browser.selectWorkspace(wsLink)).not.toBeNull();
    expect(browser.findRegisteredWorkspaceForPath(subA)).toBe(wsLink);
    expect(browser.findRegisteredWorkspaceForPath(subB)).toBeNull();

    // Repoint the registered symlinked workspace to real-b and delete real-a.
    rmSync(wsLink, { recursive: true, force: true });
    symlinkSync(realB, wsLink, 'junction');
    expect(browser.findRegisteredWorkspaceForPath(subA)).toBeNull();
    expect(browser.findRegisteredWorkspaceForPath(subB)).toBe(wsLink);

    rmSync(realA, { recursive: true, force: true });
    expect(browser.findRegisteredWorkspaceForPath(subA)).toBeNull();
    expect(browser.findRegisteredWorkspaceForPath(subB)).toBe(wsLink);

    // Dangling symlink target resolves to null without throwing.
    rmSync(realB, { recursive: true, force: true });
    expect(browser.findRegisteredWorkspaceForPath(wsLink)).toBeNull();
    expect(browser.findRegisteredWorkspaceForPath(subB)).toBeNull();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

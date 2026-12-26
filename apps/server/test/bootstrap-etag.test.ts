/**
 * Regression suite for GET /v1/product/bootstrap ETag invalidation:
 * - Equal-count model swaps on upstream discovery
 * - Secondary workspace git branch/dirty/commit/existence changes on ?refresh=1
 * - Memory-only (no dataDir) POST /v1/memory mutations & disk-backed fail-fast persistence
 * Author: Tanner
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DeclarativeMemoryState, WorkspaceDirectoryEntry } from '@osmat/protocol';
import { DesktopNativeBridge } from '../src/desktop-bridge.js';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { ProductStore } from '../src/product-store.js';
import { handleOsmatProductRoute } from '../src/routes-product.js';
import { OsmatHubStore } from '../src/store.js';
import type { RegisteredWorkspaceBrowser } from '../src/workspace-browser.js';
import { NodeWorkspaceOperations } from '../src/workspace-ops.js';

const jsonHeaders = { 'Content-Type': 'application/json' };

async function initGitRepo(dir: string, branch = 'main'): Promise<void> {
  execFileSync('git', ['init', '-b', branch], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@osmat.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
  await writeFile(join(dir, 'README.md'), '# test\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

interface BootstrapPayload {
  ok: boolean;
  models: Array<{ id: string; displayName?: string }>;
  workspaces: WorkspaceDirectoryEntry[];
  memory: DeclarativeMemoryState;
}

describe('GET /v1/product/bootstrap ETag invalidation', () => {
  const activeServers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (activeServers.length > 0) await activeServers.pop()!.shutdown();
    while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  async function makeDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('invalidates bootstrap ETag on equal-count model swaps across conditional 304 and ?refresh=1 200 requests', async () => {
    const workspaceDir = await makeDir('osmat-etag-models-ws-');
    let upstreamModels: Array<{ id: string; display_name?: string }> = [
      { id: 'openai/gpt-5-mini' },
      { id: 'anthropic/claude-sonnet-4-6' },
    ];
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ data: upstreamModels }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });

    const srv = createOsmatServer({
      port: 0,
      workspaceDir,
      magpieUrl: 'http://127.0.0.1:4401',
      skipAdbProbe: true,
      fetchImpl,
    });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const res1 = await fetch(`${url}/v1/product/bootstrap`);
    expect(res1.status).toBe(200);
    const etag1 = res1.headers.get('etag');
    expect(etag1).toBeTruthy();
    const body1 = (await res1.json()) as BootstrapPayload;
    expect(body1.models.map((m) => m.id)).toEqual(['openai/gpt-5-mini', 'anthropic/claude-sonnet-4-6']);

    // Unchanged state still returns 304 on conditional request and keeps same ETag on 200.
    const res304 = await fetch(`${url}/v1/product/bootstrap`, { headers: { 'If-None-Match': etag1! } });
    expect(res304.status).toBe(304);
    expect(res304.headers.get('etag')).toBe(etag1);

    // Swap model IDs while keeping discoveredCount identical (2 -> 2).
    upstreamModels = [
      { id: 'openai/gpt-5-mini' },
      { id: 'google/gemini-2.5-pro' },
    ];

    // Conditional ?refresh=1 must NOT return stale 304.
    const condRefresh = await fetch(`${url}/v1/product/bootstrap?refresh=1`, {
      headers: { 'If-None-Match': etag1! },
    });
    expect(condRefresh.status).toBe(200);
    const etag2 = condRefresh.headers.get('etag');
    expect(etag2).toBeTruthy();
    expect(etag2).not.toBe(etag1);
    const body2 = (await condRefresh.json()) as BootstrapPayload;
    expect(body2.models.map((m) => m.id)).toEqual(['openai/gpt-5-mini', 'google/gemini-2.5-pro']);

    // Unconditional ?refresh=1 after another equal-count swap must NOT reuse stale cached 200 buffer.
    upstreamModels = [
      { id: 'deepseek/deepseek-reasoner' },
      { id: 'google/gemini-2.5-pro' },
    ];
    const uncondRefresh = await fetch(`${url}/v1/product/bootstrap?refresh=1`);
    expect(uncondRefresh.status).toBe(200);
    const etag3 = uncondRefresh.headers.get('etag');
    expect(etag3).not.toBe(etag2);
    const body3 = (await uncondRefresh.json()) as BootstrapPayload;
    expect(body3.models.map((m) => m.id)).toEqual(['deepseek/deepseek-reasoner', 'google/gemini-2.5-pro']);

    // Subsequent unchanged conditional request hits 304 again with the latest ETag.
    const res304After = await fetch(`${url}/v1/product/bootstrap`, { headers: { 'If-None-Match': etag3! } });
    expect(res304After.status).toBe(304);

    // Equal IDs with changed display metadata are different response bodies.
    upstreamModels = [
      { id: 'deepseek/deepseek-reasoner', display_name: 'Renamed Model' },
      { id: 'google/gemini-2.5-pro' },
    ];
    const renamed = await fetch(`${url}/v1/product/bootstrap?refresh=1`, { headers: { 'If-None-Match': etag3! } });
    expect(renamed.status).toBe(200);
    expect(renamed.headers.get('etag')).not.toBe(etag3);
    expect(((await renamed.json()) as BootstrapPayload).models[0]?.displayName).toBe('Renamed Model');

    // Empty models list produces a deterministic ETag as well.
    upstreamModels = [];
    const emptyRes1 = await fetch(`${url}/v1/product/bootstrap?refresh=1`);
    expect(emptyRes1.status).toBe(200);
    const emptyEtag = emptyRes1.headers.get('etag');
    expect(emptyEtag).not.toBe(etag3);
    const empty304 = await fetch(`${url}/v1/product/bootstrap`, { headers: { 'If-None-Match': emptyEtag! } });
    expect(empty304.status).toBe(304);
  });

  it('invalidates bootstrap ETag when a secondary workspace switches git branch, becomes dirty, or disappears', async () => {
    const primaryWs = await makeDir('osmat-etag-primary-ws-');
    const secondaryWs = await makeDir('osmat-etag-secondary-ws-');
    const nonGitWs = await makeDir('osmat-etag-nongit-ws-');
    await initGitRepo(primaryWs, 'main');
    await initGitRepo(secondaryWs, 'main');

    const srv = createOsmatServer({
      port: 0,
      workspaceDir: primaryWs,
      skipAdbProbe: true,
    });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // Register secondary git workspace and a non-git workspace.
    for (const path of [secondaryWs, nonGitWs]) {
      const sel = await fetch(`${url}/v1/workspaces/select`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ path }),
      });
      expect(sel.status).toBe(200);
    }

    const res1 = await fetch(`${url}/v1/product/bootstrap?refresh=1`);
    expect(res1.status).toBe(200);
    const etag1 = res1.headers.get('etag')!;
    const body1 = (await res1.json()) as BootstrapPayload;
    const sec1 = body1.workspaces.find((w) => w.path === secondaryWs);
    expect(sec1?.gitBranch).toBe('main');
    expect(sec1?.gitDirtyCount).toBe(0);
    const nonGit1 = body1.workspaces.find((w) => w.path === nonGitWs);
    expect(nonGit1?.isGitRepo).toBe(false);
    expect(nonGit1?.exists).toBe(true);

    // Unchanged state hits 304 (even with non-git workspace having undefined git fields).
    const hit304 = await fetch(`${url}/v1/product/bootstrap`, { headers: { 'If-None-Match': etag1 } });
    expect(hit304.status).toBe(304);

    // Switch branch in secondary workspace only (primary workspace untouched).
    execFileSync('git', ['checkout', '-b', 'feat/secondary-branch'], { cwd: secondaryWs, stdio: 'ignore' });

    // Conditional ?refresh=1 must return 200 with updated secondary branch and new ETag.
    const condRefresh = await fetch(`${url}/v1/product/bootstrap?refresh=1`, {
      headers: { 'If-None-Match': etag1 },
    });
    expect(condRefresh.status).toBe(200);
    const etag2 = condRefresh.headers.get('etag')!;
    expect(etag2).not.toBe(etag1);
    const body2 = (await condRefresh.json()) as BootstrapPayload;
    expect(body2.workspaces.find((w) => w.path === secondaryWs)?.gitBranch).toBe('feat/secondary-branch');

    // Dirty the secondary workspace and make an unconditional ?refresh=1 request.
    await writeFile(join(secondaryWs, 'dirty.txt'), 'uncommitted\n', 'utf8');
    const dirtyRefresh = await fetch(`${url}/v1/product/bootstrap?refresh=1`);
    expect(dirtyRefresh.status).toBe(200);
    const etag3 = dirtyRefresh.headers.get('etag')!;
    expect(etag3).not.toBe(etag2);
    const body3 = (await dirtyRefresh.json()) as BootstrapPayload;
    expect(body3.workspaces.find((w) => w.path === secondaryWs)?.gitDirtyCount).toBe(1);

    // Remove the non-git workspace directory so exists transitions true -> false.
    await rm(nonGitWs, { recursive: true, force: true });
    const missingRefresh = await fetch(`${url}/v1/product/bootstrap?refresh=1`, {
      headers: { 'If-None-Match': etag3 },
    });
    expect(missingRefresh.status).toBe(200);
    const etag4 = missingRefresh.headers.get('etag')!;
    expect(etag4).not.toBe(etag3);
    const body4 = (await missingRefresh.json()) as BootstrapPayload;
    expect(body4.workspaces.find((w) => w.path === nonGitWs)?.exists).toBe(false);
  });

  it('invalidates conditional and cached bootstrap responses when only gitRepoName or gitLastCommitSubject changes', async () => {
    const workspaceDir = await makeDir('osmat-etag-reponame-ws-');
    let currentWorkspaces: WorkspaceDirectoryEntry[] = [
      {
        id: 'ws-synthetic-1',
        path: workspaceDir,
        label: 'Synthetic Repo',
        exists: true,
        isGitRepo: true,
        gitBranch: 'main',
        gitDirtyCount: 0,
        gitAhead: 0,
        gitBehind: 0,
        gitRepoName: 'example/old',
        gitLastCommitHash: 'abc1234',
        gitLastCommitSubject: 'initial commit',
      },
    ];
    const refreshCalls: boolean[] = [];
    const workspaceBrowser = {
      listWorkspaces: async (forceRefresh = false) => {
        refreshCalls.push(forceRefresh);
        return currentWorkspaces.map((w) => ({ ...w }));
      },
    } as unknown as RegisteredWorkspaceBrowser;

    const store = new OsmatHubStore();
    const productStore = new ProductStore();
    const options = {
      productStore,
      workspace: new NodeWorkspaceOperations(workspaceDir),
      desktopBridge: new DesktopNativeBridge(),
      workspaceBrowser,
      sessionCwds: new Map<string, string>(),
      skipAdbProbe: true,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ data: [] }), { status: 200, headers: jsonHeaders })) as typeof fetch,
    };

    const server = createServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      void handleOsmatProductRoute(req, res, reqUrl, store, options);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const res1 = await fetch(`${baseUrl}/v1/product/bootstrap`);
      expect(res1.status).toBe(200);
      const etag1 = res1.headers.get('etag')!;
      expect(etag1).toBeTruthy();
      const body1 = (await res1.json()) as BootstrapPayload;
      expect(body1.workspaces[0]?.gitRepoName).toBe('example/old');
      expect(body1.workspaces[0]?.gitLastCommitSubject).toBe('initial commit');

      // Unchanged state hits 304.
      const unchanged304 = await fetch(`${baseUrl}/v1/product/bootstrap`, {
        headers: { 'If-None-Match': etag1 },
      });
      expect(unchanged304.status).toBe(304);

      // Change ONLY gitRepoName (example/old -> example/new), keeping all other fields identical.
      currentWorkspaces = [{ ...currentWorkspaces[0]!, gitRepoName: 'example/new' }];
      const condRepoName = await fetch(`${baseUrl}/v1/product/bootstrap?refresh=1`, {
        headers: { 'If-None-Match': etag1 },
      });
      expect(condRepoName.status).toBe(200);
      const etag2 = condRepoName.headers.get('etag')!;
      expect(etag2).not.toBe(etag1);
      const body2 = (await condRepoName.json()) as BootstrapPayload;
      expect(body2.workspaces[0]?.gitRepoName).toBe('example/new');
      expect(refreshCalls.at(-1)).toBe(true);

      // Unconditional ?refresh=1 after another gitRepoName-only change must NOT serve stale cached 200 JSON.
      currentWorkspaces = [{ ...currentWorkspaces[0]!, gitRepoName: 'example/renamed' }];
      const uncondRepoName = await fetch(`${baseUrl}/v1/product/bootstrap?refresh=1`);
      expect(uncondRepoName.status).toBe(200);
      const etag3 = uncondRepoName.headers.get('etag')!;
      expect(etag3).not.toBe(etag2);
      const body3 = (await uncondRepoName.json()) as BootstrapPayload;
      expect(body3.workspaces[0]?.gitRepoName).toBe('example/renamed');

      // Change ONLY gitLastCommitSubject, keeping gitLastCommitHash and all other fields identical.
      currentWorkspaces = [{ ...currentWorkspaces[0]!, gitLastCommitSubject: 'amended subject' }];
      const condSubject = await fetch(`${baseUrl}/v1/product/bootstrap?refresh=1`, {
        headers: { 'If-None-Match': etag3 },
      });
      expect(condSubject.status).toBe(200);
      const etag4 = condSubject.headers.get('etag')!;
      expect(etag4).not.toBe(etag3);
      const body4 = (await condSubject.json()) as BootstrapPayload;
      expect(body4.workspaces[0]?.gitLastCommitSubject).toBe('amended subject');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      productStore.close();
    }
  });

  it('invalidates bootstrap ETag on memory-only POST /v1/memory edits without writing files', async () => {
    const workspaceDir = await makeDir('osmat-etag-memonly-ws-');
    // No dataDir -> memory-only ProductStore
    const srv = createOsmatServer({
      port: 0,
      workspaceDir,
      skipAdbProbe: true,
    });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const revBefore = srv.productStore.getRevision();
    const res1 = await fetch(`${url}/v1/product/bootstrap`);
    expect(res1.status).toBe(200);
    const etag1 = res1.headers.get('etag')!;
    const body1 = (await res1.json()) as BootstrapPayload;
    expect(body1.memory.memoryEntries).toEqual([]);

    // Confirm unchanged conditional 304 works before mutation.
    const pre304 = await fetch(`${url}/v1/product/bootstrap`, { headers: { 'If-None-Match': etag1 } });
    expect(pre304.status).toBe(304);

    // Mutate memory via POST /v1/memory in memory-only mode.
    const addRes = await fetch(`${url}/v1/memory`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ action: 'add', target: 'MEMORY.md', content: 'Remember bootstrap ETag fix' }),
    });
    expect(addRes.status).toBe(200);
    expect(srv.productStore.getRevision()).toBe(revBefore + 1);

    // Conditional request with old ETag must return 200 with the new memory entry.
    const condAfterAdd = await fetch(`${url}/v1/product/bootstrap`, { headers: { 'If-None-Match': etag1 } });
    expect(condAfterAdd.status).toBe(200);
    const etag2 = condAfterAdd.headers.get('etag')!;
    expect(etag2).not.toBe(etag1);
    const body2 = (await condAfterAdd.json()) as BootstrapPayload;
    expect(body2.memory.memoryEntries).toContain('Remember bootstrap ETag fix');

    // Patch memory and verify unconditional ?refresh=1 also returns fresh content and new ETag.
    const patchRes = await fetch(`${url}/v1/memory`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        action: 'patch',
        target: 'MEMORY.md',
        oldText: 'Remember bootstrap ETag fix',
        content: 'Updated bootstrap ETag note',
      }),
    });
    expect(patchRes.status).toBe(200);
    const afterPatch = await fetch(`${url}/v1/product/bootstrap?refresh=1`);
    expect(afterPatch.status).toBe(200);
    const etag3 = afterPatch.headers.get('etag')!;
    expect(etag3).not.toBe(etag2);
    const body3 = (await afterPatch.json()) as BootstrapPayload;
    expect(body3.memory.memoryEntries).toContain('Updated bootstrap ETag note');

    // Verify no MEMORY.md file was written to workspaceDir in memory-only mode.
    expect(existsSync(join(workspaceDir, 'MEMORY.md'))).toBe(false);

    // Verify summary=1 and fast=1 still return expected shapes and 304 on repeat.
    const sumRes = await fetch(`${url}/v1/product/bootstrap?summary=1&fast=1`);
    expect(sumRes.status).toBe(200);
    const sumEtag = sumRes.headers.get('etag')!;
    const sumBody = (await sumRes.json()) as BootstrapPayload;
    expect(sumBody.memory.memoryEntries).toEqual([]);
    const sum304 = await fetch(`${url}/v1/product/bootstrap?summary=1&fast=1`, {
      headers: { 'If-None-Match': sumEtag },
    });
    expect(sum304.status).toBe(304);
  });

  it('keeps disk-backed persistMemoryFiles persisting to disk and fail-fast on write error', async () => {
    const dataDir = await makeDir('osmat-etag-disk-data-');
    const store = new ProductStore({ dataDir });
    try {
      const ok = store.mutateMemory({ action: 'add', target: 'MEMORY.md', content: 'Disk-backed memory note' });
      expect(ok.ok).toBe(true);
      const memPath = join(dataDir, 'MEMORY.md');
      expect(existsSync(memPath)).toBe(true);
      expect(readFileSync(memPath, 'utf8')).toContain('Disk-backed memory note');

      // Replace USER.md target path with a directory to force an atomic rename/write error (fail-fast).
      const userDir = join(dataDir, 'USER.md');
      mkdirSync(userDir, { recursive: true });
      expect(() => store.mutateMemory({ action: 'add', target: 'USER.md', content: 'Should fail fast' })).toThrow();
    } finally {
      store.close();
    }
  });
});

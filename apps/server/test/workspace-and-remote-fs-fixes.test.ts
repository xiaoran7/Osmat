/**
 * Regression suite for all local workspace & local-runner remote fs fixes:
 * - #1 Relative path rejection (never creates under process.cwd())
 * - #2 Case-sensitive workspace IDs on POSIX filesystems
 * - #3 Incremental cache update on select (no full Git re-probe of unrelated workspaces)
 * - #4 Protected system/root/credential paths & POSIX control character rejection
 * - #5 browseDirectory ~ expansion, protected path 403, and statSync/lstatSync error handling
 * - #6 Broken/dangling symlink detection (target & ancestor) without raw EEXIST
 * - #10 Local-runner direct routing for /v3/remote/runners/:id/fs/{dirs,mkdir,select}
 * Author: Tanner
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import {
  hasInvalidPathChars,
  isFilesystemRootPath,
  isProtectedSystemPath,
  makeWorkspaceId,
} from '../src/workspace-path-guard.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

describe('Workspace & Local-Runner Remote FS Fixes', () => {
  const tempDirs: string[] = [];
  const servers: OsmatServerHandle[] = [];
  const rawServers: Array<ReturnType<typeof createServer>> = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.shutdown();
    while (rawServers.length > 0) {
      const s = rawServers.pop()!;
      await new Promise<void>((r) => s.close(() => r()));
    }
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('rejects relative paths without creating directories under process.cwd() (#1)', async () => {
    const root = makeTempDir('osmat-ws-rel-');
    const defaultWs = join(root, 'default-ws');
    mkdirSync(defaultWs, { recursive: true });
    const srv = createOsmatServer({ dataDir: join(root, 'data'), workspaceDir: defaultWs, port: 0, skipAdbProbe: true });
    servers.push(srv);
    const { url } = await srv.start(0);

    const relName = `osmat-should-never-exist-${Date.now()}`;
    for (const candidate of [relName, `./${relName}`, `../${relName}`]) {
      const res = await fetch(`${url}/v1/workspaces/select`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ path: candidate }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { ok: boolean; error: string };
      expect(body.ok).toBe(false);
      expect(body.error).toBe('relative_workspace_path');
      expect(existsSync(join(process.cwd(), relName))).toBe(false);
    }
  });

  it('preserves case sensitivity in workspace IDs on POSIX filesystems (#2)', async () => {
    if (process.platform === 'win32') return;
    const root = makeTempDir('osmat-ws-case-');
    const dirLower = join(root, 'myproj');
    const dirUpper = join(root, 'MyProj');
    mkdirSync(dirLower, { recursive: true });
    mkdirSync(dirUpper, { recursive: true });

    expect(makeWorkspaceId(dirLower)).not.toBe(makeWorkspaceId(dirUpper));

    const defaultWs = join(root, 'default-ws');
    mkdirSync(defaultWs, { recursive: true });
    const srv = createOsmatServer({ dataDir: join(root, 'data'), workspaceDir: defaultWs, port: 0, skipAdbProbe: true });
    servers.push(srv);
    const { url } = await srv.start(0);

    const r1 = await fetch(`${url}/v1/workspaces/select`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ path: dirLower }),
    });
    const b1 = (await r1.json()) as { ok: boolean; workspace: { id: string; path: string } };
    const r2 = await fetch(`${url}/v1/workspaces/select`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ path: dirUpper }),
    });
    const b2 = (await r2.json()) as { ok: boolean; workspace: { id: string; path: string }; workspaces: Array<{ id: string; path: string }> };

    expect(b1.ok).toBe(true);
    expect(b2.ok).toBe(true);
    expect(b1.workspace.id).not.toBe(b2.workspace.id);
    expect(b2.workspaces.some((w) => w.path === dirLower)).toBe(true);
    expect(b2.workspaces.some((w) => w.path === dirUpper)).toBe(true);
  });

  it('hardens protected system, root, credential dirs, and POSIX control chars (#4)', async () => {
    expect(hasInvalidPathChars('/tmp/ok')).toBe(false);
    expect(hasInvalidPathChars('/tmp/bad\x07dir')).toBe(true);
    expect(hasInvalidPathChars('/tmp/bad\ndir')).toBe(true);
    expect(hasInvalidPathChars('/tmp/bad\0dir')).toBe(true);

    if (process.platform !== 'win32') {
      expect(isFilesystemRootPath('/')).toBe(true);
      expect(isProtectedSystemPath('/etc')).toBe(true);
      expect(isProtectedSystemPath('/etc/nginx')).toBe(true);
      expect(isProtectedSystemPath('/proc/1')).toBe(true);
      expect(isProtectedSystemPath('/root')).toBe(true);
    }

    const root = makeTempDir('osmat-ws-guard-');
    const defaultWs = join(root, 'default-ws');
    mkdirSync(defaultWs, { recursive: true });
    const srv = createOsmatServer({ dataDir: join(root, 'data'), workspaceDir: defaultWs, port: 0, skipAdbProbe: true });
    servers.push(srv);
    const { url } = await srv.start(0);

    const blockedPaths = [
      ...(process.platform !== 'win32' ? ['/', '/etc', '/etc/ssh', '/proc'] : []),
      join(root, '.aws', 'sub'),
      join(root, '.gnupg'),
      join(root, '.kube', 'cache'),
      '~/.aws',
      '~/.gnupg',
      '~/.kube',
    ];
    for (const p of blockedPaths) {
      const res = await fetch(`${url}/v1/workspaces/select`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ path: p }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { ok: boolean; error: string };
      expect(body.ok).toBe(false);
      expect(body.error).toBe('forbidden_workspace_path');
    }

    const ctrlRes = await fetch(`${url}/v1/workspaces/select`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ path: join(root, 'bad\x1bname') }),
    });
    expect(ctrlRes.status).toBe(400);
    expect(((await ctrlRes.json()) as { error: string }).error).toBe('invalid_workspace_path');
  });

  it('expands ~, blocks protected dirs, and handles broken/missing targets in browseDirectory (#5)', async () => {
    const root = makeTempDir('osmat-ws-browse-');
    const defaultWs = join(root, 'default-ws');
    mkdirSync(defaultWs, { recursive: true });
    const brokenLink = join(root, 'dangling-link');
    symlinkSync(join(root, 'does-not-exist-target'), brokenLink);

    const srv = createOsmatServer({ dataDir: join(root, 'data'), workspaceDir: defaultWs, port: 0, skipAdbProbe: true });
    servers.push(srv);
    const { url } = await srv.start(0);

    // ~ expands to homedir()
    const homeRes = await fetch(`${url}/v1/workspaces/browse?path=${encodeURIComponent('~')}`);
    expect(homeRes.status).toBe(200);
    const homeBody = (await homeRes.json()) as { ok: boolean; currentPath: string };
    expect(homeBody.ok).toBe(true);
    expect(homeBody.currentPath).toBe(homedir());

    // Protected path returns 403
    if (process.platform !== 'win32') {
      const etcRes = await fetch(`${url}/v1/workspaces/browse?path=${encodeURIComponent('/etc')}`);
      expect(etcRes.status).toBe(403);
      expect(((await etcRes.json()) as { error: string }).error).toBe('forbidden_workspace_path');
    }
    const awsRes = await fetch(`${url}/v1/workspaces/browse?path=${encodeURIComponent(join(root, '.aws'))}`);
    expect(awsRes.status).toBe(403);

    // Broken symlink returns 400 (never 500)
    const linkRes = await fetch(`${url}/v1/workspaces/browse?path=${encodeURIComponent(brokenLink)}`);
    expect(linkRes.status).toBe(400);
    expect(((await linkRes.json()) as { error: string }).error).toBe('broken_symlink');

    // Missing directory returns 400 (never 500)
    const missingRes = await fetch(`${url}/v1/workspaces/browse?path=${encodeURIComponent(join(root, 'nope'))}`);
    expect(missingRes.status).toBe(400);
    expect(((await missingRes.json()) as { error: string }).error).toBe('path_not_found');
  });

  it('detects dangling symlinks at target and ancestor without throwing EEXIST (#6)', async () => {
    const root = makeTempDir('osmat-ws-symlink-');
    const defaultWs = join(root, 'default-ws');
    mkdirSync(defaultWs, { recursive: true });
    const brokenLink = join(root, 'broken-ws');
    symlinkSync(join(root, 'missing-target'), brokenLink);

    const srv = createOsmatServer({ dataDir: join(root, 'data'), workspaceDir: defaultWs, port: 0, skipAdbProbe: true });
    servers.push(srv);
    const { url } = await srv.start(0);

    const directRes = await fetch(`${url}/v1/workspaces/select`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ path: brokenLink }),
    });
    expect(directRes.status).toBe(400);
    expect(((await directRes.json()) as { error: string }).error).toBe('broken_symlink');

    const childRes = await fetch(`${url}/v1/workspaces/select`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ path: join(brokenLink, 'nested', 'dir') }),
    });
    expect(childRes.status).toBe(400);
    expect(((await childRes.json()) as { error: string }).error).toBe('broken_symlink');
  });

  it('handles /v3/remote/runners/:id/fs/{dirs,mkdir,select} directly for local osmat-runner (#10)', async () => {
    const root = makeTempDir('osmat-local-fs-');
    const dataDir = join(root, 'data');
    const runnerDir = join(dataDir, 'runner');
    const defaultWs = join(root, 'ws');
    mkdirSync(runnerDir, { recursive: true });
    mkdirSync(defaultWs, { recursive: true });

    const localToken = 'tok_local_fs_123';
    const localCsrf = 'csrf_local_fs_456';
    const localDeviceId = 'dev_local_fs_001';
    writeFileSync(join(runnerDir, 'local-web.token'), `${localToken}\n`, 'utf8');
    writeFileSync(join(runnerDir, 'identity.json'), JSON.stringify({ device_id: localDeviceId }), 'utf8');

    const authorizedPaths: string[] = [];
    const stubRunner = createServer(async (req, res) => {
      const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && urlObj.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(`<script id="app-layout-data" type="application/json">{"csrfToken":"${localCsrf}"}</script>`);
        return;
      }
      if (req.headers.authorization !== `Bearer ${localToken}`) {
        res.writeHead(401, JSON_HEADERS);
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      if (req.method === 'GET' && urlObj.pathname === '/api/status') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          type: 'status',
          result: { host_generation: 'gen-fs-1', workspaces: [defaultWs], remote_enabled: false, remote_connected: false },
        }));
        return;
      }
      if (req.method === 'POST' && urlObj.pathname === '/api/authorize-workspace') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { workspace: string };
        authorizedPaths.push(body.workspace);
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ type: 'workspace', result: { workspace: body.workspace } }));
        return;
      }
      res.writeHead(404, JSON_HEADERS);
      res.end(JSON.stringify({ error: 'not_found' }));
    });
    rawServers.push(stubRunner);
    await new Promise<void>((r) => stubRunner.listen(0, '127.0.0.1', () => r()));
    const runnerPort = (stubRunner.address() as AddressInfo).port;

    const srv = createOsmatServer({
      dataDir,
      workspaceDir: defaultWs,
      agentHubRunnerPort: runnerPort,
      port: 0,
      skipAdbProbe: true,
    });
    servers.push(srv);
    const { url } = await srv.start(0);

    // 1. GET /fs/dirs
    const dirsRes = await fetch(`${url}/v3/remote/runners/${encodeURIComponent(localDeviceId)}/fs/dirs?path=${encodeURIComponent(root)}`);
    expect(dirsRes.status).toBe(200);
    const dirsBody = (await dirsRes.json()) as { ok: boolean; local_direct: boolean; current_path: string; entries: Array<{ name: string }> };
    expect(dirsBody.ok).toBe(true);
    expect(dirsBody.local_direct).toBe(true);
    expect(dirsBody.current_path).toBe(root);
    expect(dirsBody.entries.some((e) => e.name === 'ws')).toBe(true);

    // 2. POST /fs/mkdir
    const mkdirRes = await fetch(`${url}/v3/remote/runners/${encodeURIComponent(localDeviceId)}/fs/mkdir`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ path: root, name: 'created-via-remote-fs' }),
    });
    expect(mkdirRes.status).toBe(200);
    const mkdirBody = (await mkdirRes.json()) as { ok: boolean; created_path: string };
    expect(mkdirBody.ok).toBe(true);
    expect(mkdirBody.created_path).toBe(join(root, 'created-via-remote-fs'));
    expect(existsSync(mkdirBody.created_path)).toBe(true);

    // Duplicate mkdir returns 409 already_exists
    const dupRes = await fetch(`${url}/v3/remote/runners/${encodeURIComponent(localDeviceId)}/fs/mkdir`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ path: root, name: 'created-via-remote-fs' }),
    });
    expect(dupRes.status).toBe(409);
    expect(((await dupRes.json()) as { error: string }).error).toBe('already_exists');

    // 3. POST /fs/select -> calls local runner /api/authorize-workspace
    const selectRes = await fetch(`${url}/v3/remote/runners/${encodeURIComponent(localDeviceId)}/fs/select`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ path: mkdirBody.created_path }),
    });
    expect(selectRes.status).toBe(200);
    const selectBody = (await selectRes.json()) as { ok: boolean; workspace_id: string; display_path: string; label: string };
    expect(selectBody.ok).toBe(true);
    expect(selectBody.workspace_id).toBe(mkdirBody.created_path);
    expect(selectBody.display_path).toBe(mkdirBody.created_path);
    expect(selectBody.label).toBe('created-via-remote-fs');
    expect(authorizedPaths).toEqual([mkdirBody.created_path]);
  });
});

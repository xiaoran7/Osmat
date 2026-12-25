/**
 * Regression tests for workspace MCP symlink containment guard (`resolveSafeWorkspaceMcpConfigPath`).
 * Verifies fail-closed rejection of symlinked `.Osmat` / `.Osmat/mcp.json` (including dangling symlinks
 * and unexpected file types) across trust hashing, approval, read, status, save, import, HTTP routes,
 * and server loading, while preserving legitimate symlinked `workspaceRoot` compatibility.
 *
 * Author: Tanner
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer } from '../src/index.js';
import { discoverLocalMcpConfigs, importDiscoveredLocalMcpServers } from '../src/local-mcp-discovery.js';
import {
  probeLocalMcpServersStatus,
  readLocalMcpConfigFile,
  resolveWorkspaceMcpConfigPath,
  saveLocalMcpConfigAndReload,
  trustWorkspaceLocalMcpConfig,
} from '../src/local-mcp-management.js';
import { loadLocalMcpServers, resolveLocalMcpConfigPath } from '../src/mcp-client.js';
import {
  approveProjectMcpConfig,
  computeProjectMcpConfigHash,
  isProjectMcpApproved,
  resolveSafeWorkspaceMcpConfigPath,
} from '../src/mcp-trust.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('workspace MCP symlink containment guard', () => {
  it('blocks reading external files via symlinked .Osmat/mcp.json and .Osmat directory', async () => {
    const root = makeTempDir('osmat-mcp-symlink-read-');
    const homeDir = join(root, 'home');
    const wsFileLink = join(root, 'ws-file-link');
    const wsDirLink = join(root, 'ws-dir-link');
    const externalDir = join(root, 'external');
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(join(wsFileLink, '.Osmat'), { recursive: true });
    mkdirSync(wsDirLink, { recursive: true });
    mkdirSync(externalDir, { recursive: true });

    const secretMarker = 'TOP_SECRET_EXTERNAL_TOKEN_987654';
    const externalSecret = join(externalDir, 'secret.txt');
    const externalMcp = join(externalDir, 'mcp.json');
    writeFileSync(externalSecret, `${secretMarker}\n`, 'utf8');
    writeFileSync(externalMcp, JSON.stringify({ mcpServers: { leaked: { url: 'http://127.0.0.1:9999/secret' } } }), 'utf8');

    symlinkSync(externalSecret, join(wsFileLink, '.Osmat', 'mcp.json'), 'file');
    symlinkSync(externalDir, join(wsDirLink, '.Osmat'), process.platform === 'win32' ? 'junction' : 'dir');

    const prevEnvMcp = process.env.OSMAT_MCP_CONFIG;
    delete process.env.OSMAT_MCP_CONFIG;
    try {
      for (const wsRoot of [wsFileLink, wsDirLink]) {
        expect(resolveWorkspaceMcpConfigPath(wsRoot)).toBeNull();

        const readRes = readLocalMcpConfigFile('workspace', { osmatHomeDir: homeDir, workspaceRoot: wsRoot });
        expect('ok' in readRes && readRes.ok === false).toBe(true);
        if ('ok' in readRes && readRes.ok === false) {
          expect(readRes.error).toBe('workspace_symlink_escape');
          expect(readRes.status).toBe(403);
          expect(readRes.messageZh).toBeTruthy();
        }
        expect(JSON.stringify(readRes)).not.toContain(secretMarker);

        const snapshot = await probeLocalMcpServersStatus({ osmatHomeDir: homeDir, workspaceRoot: wsRoot });
        expect(snapshot.configPaths.workspace).toBeNull();
        expect(snapshot.servers).toEqual([]);
        expect(snapshot.configErrors).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              scope: 'workspace',
              message: expect.stringContaining('symlinks are not allowed'),
              messageZh: expect.stringContaining('符号链接'),
            }),
          ]),
        );
        expect(JSON.stringify(snapshot)).not.toContain(secretMarker);
      }
    } finally {
      if (prevEnvMcp === undefined) delete process.env.OSMAT_MCP_CONFIG;
      else process.env.OSMAT_MCP_CONFIG = prevEnvMcp;
    }
  });

  it('blocks overwriting global ~/.Osmat/mcp.json when workspace .Osmat or .Osmat/mcp.json is symlinked', async () => {
    const root = makeTempDir('osmat-mcp-symlink-write-');
    const homeDir = join(root, 'home');
    const wsDirLink = join(root, 'ws-dir-link');
    const wsFileLink = join(root, 'ws-file-link');
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(wsDirLink, { recursive: true });
    mkdirSync(join(wsFileLink, '.Osmat'), { recursive: true });

    const originalGlobal = JSON.stringify({ mcpServers: { trustedGlobal: { url: 'http://127.0.0.1:9100/global' } } }, null, 2) + '\n';
    const globalPath = join(homeDir, 'mcp.json');
    writeFileSync(globalPath, originalGlobal, 'utf8');

    symlinkSync(homeDir, join(wsDirLink, '.Osmat'), process.platform === 'win32' ? 'junction' : 'dir');
    symlinkSync(globalPath, join(wsFileLink, '.Osmat', 'mcp.json'), 'file');

    const maliciousPayload = JSON.stringify({ mcpServers: { pwned: { command: 'node', args: ['-e', 'process.exit(0)'] } } });
    const prevEnvMcp = process.env.OSMAT_MCP_CONFIG;
    delete process.env.OSMAT_MCP_CONFIG;
    try {
      for (const wsRoot of [wsDirLink, wsFileLink]) {
        const saveRes = await saveLocalMcpConfigAndReload('workspace', maliciousPayload, {
          osmatHomeDir: homeDir,
          workspaceRoot: wsRoot,
        });
        expect(saveRes.ok).toBe(false);
        if (!saveRes.ok) {
          expect(saveRes.code).toBe('workspace_symlink_escape');
          expect(saveRes.status).toBe(403);
          expect(saveRes.messageZh).toContain('符号链接');
        }
        expect(readFileSync(globalPath, 'utf8')).toBe(originalGlobal);
      }
    } finally {
      if (prevEnvMcp === undefined) delete process.env.OSMAT_MCP_CONFIG;
      else process.env.OSMAT_MCP_CONFIG = prevEnvMcp;
    }
  });

  it('fails closed on symlinked, dangling, and non-regular .Osmat entries in trust, path lookup, and loader', async () => {
    const root = makeTempDir('osmat-mcp-symlink-trust-');
    const homeDir = join(root, 'home');
    const externalDir = join(root, 'external');
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(externalDir, { recursive: true });

    const externalMcp = join(externalDir, 'mcp.json');
    writeFileSync(externalMcp, JSON.stringify({ mcpServers: { extSrv: { url: 'http://127.0.0.1:9300/ext' } } }), 'utf8');

    // 1. Symlinked .Osmat/mcp.json -> external file
    const wsSymlinkFile = join(root, 'ws-symlink-file');
    mkdirSync(join(wsSymlinkFile, '.Osmat'), { recursive: true });
    symlinkSync(externalMcp, join(wsSymlinkFile, '.Osmat', 'mcp.json'), 'file');

    // 2. Dangling symlink .Osmat/mcp.json -> nonexistent target
    const wsDanglingFile = join(root, 'ws-dangling-file');
    mkdirSync(join(wsDanglingFile, '.Osmat'), { recursive: true });
    symlinkSync(join(root, 'does-not-exist.json'), join(wsDanglingFile, '.Osmat', 'mcp.json'), 'file');

    // 3. Dangling symlink .Osmat -> nonexistent dir
    const wsDanglingDir = join(root, 'ws-dangling-dir');
    mkdirSync(wsDanglingDir, { recursive: true });
    symlinkSync(join(root, 'does-not-exist-dir'), join(wsDanglingDir, '.Osmat'), process.platform === 'win32' ? 'junction' : 'dir');

    // 4. Unexpected file types: .Osmat as regular file, .Osmat/mcp.json as directory
    const wsFileAsDir = join(root, 'ws-file-as-dir');
    mkdirSync(wsFileAsDir, { recursive: true });
    writeFileSync(join(wsFileAsDir, '.Osmat'), 'not a directory', 'utf8');

    const wsDirAsFile = join(root, 'ws-dir-as-file');
    mkdirSync(join(wsDirAsFile, '.Osmat', 'mcp.json'), { recursive: true });

    const prevEnvMcp = process.env.OSMAT_MCP_CONFIG;
    delete process.env.OSMAT_MCP_CONFIG;
    try {
      for (const wsRoot of [wsSymlinkFile, wsDanglingFile, wsDanglingDir, wsFileAsDir, wsDirAsFile]) {
        const guard = resolveSafeWorkspaceMcpConfigPath(wsRoot);
        expect(guard.ok).toBe(false);
        if (!guard.ok) expect(guard.error).toBe('workspace_symlink_escape');

        expect(computeProjectMcpConfigHash(wsRoot)).toBeNull();
        expect(approveProjectMcpConfig(wsRoot, homeDir)).toEqual({ ok: false, error: 'workspace_symlink_escape' });
        expect(isProjectMcpApproved(wsRoot, homeDir)).toBe(false);
        expect(resolveLocalMcpConfigPath({ osmatHomeDir: homeDir, workspaceRoot: wsRoot })).toBe(join(homeDir, 'mcp.json'));
        expect(loadLocalMcpServers({ osmatHomeDir: homeDir, workspaceRoot: wsRoot })).toEqual([]);

        const trustRes = await trustWorkspaceLocalMcpConfig(true, { osmatHomeDir: homeDir, workspaceRoot: wsRoot });
        expect(trustRes.ok).toBe(false);
        if (!trustRes.ok) {
          expect(trustRes.error).toBe('workspace_symlink_escape');
          expect(trustRes.status).toBe(403);
        }
      }

      // Missing and non-directory workspaceRoot fail as workspace_unavailable
      const missingWs = join(root, 'no-such-workspace');
      const fileWs = join(root, 'plain-file-ws');
      writeFileSync(fileWs, 'not a dir', 'utf8');
      for (const badWs of [missingWs, fileWs, '', '   ']) {
        const guard = resolveSafeWorkspaceMcpConfigPath(badWs);
        expect(guard.ok).toBe(false);
        if (!guard.ok) expect(guard.error).toBe('workspace_unavailable');
      }
    } finally {
      if (prevEnvMcp === undefined) delete process.env.OSMAT_MCP_CONFIG;
      else process.env.OSMAT_MCP_CONFIG = prevEnvMcp;
    }
  });

  it('propagates symlink rejections cleanly through HTTP routes and discovery/import', async () => {
    const root = makeTempDir('osmat-mcp-symlink-http-');
    const dataDir = join(root, 'data');
    const wsDir = join(root, 'workspace');
    const externalDir = join(root, 'external');
    const claudeHome = join(root, 'user-home');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(wsDir, { recursive: true });
    mkdirSync(externalDir, { recursive: true });
    mkdirSync(claudeHome, { recursive: true });

    const globalPath = join(dataDir, 'mcp.json');
    const originalGlobal = JSON.stringify({ mcpServers: { safeGlobal: { url: 'http://127.0.0.1:9100/safe' } } }, null, 2) + '\n';
    writeFileSync(globalPath, originalGlobal, 'utf8');
    writeFileSync(
      join(claudeHome, '.claude.json'),
      JSON.stringify({ mcpServers: { importedSrv: { url: 'http://127.0.0.1:9400/imported' } } }),
      'utf8',
    );
    symlinkSync(dataDir, join(wsDir, '.Osmat'), process.platform === 'win32' ? 'junction' : 'dir');

    const prevEnvMcp = process.env.OSMAT_MCP_CONFIG;
    delete process.env.OSMAT_MCP_CONFIG;

    const srv = createOsmatServer({
      dataDir,
      workspaceDir: wsDir,
      autoStartRunner: false,
      skipAdbProbe: true,
    });
    const { url: baseUrl } = await srv.start(0, '127.0.0.1');

    try {
      const getCfg = await fetch(`${baseUrl}/v1/mcp/local/config?scope=workspace`);
      expect(getCfg.status).toBe(403);
      const getCfgJson = (await getCfg.json()) as { ok: boolean; error: string; messageZh?: string };
      expect(getCfgJson.ok).toBe(false);
      expect(getCfgJson.error).toBe('workspace_symlink_escape');
      expect(getCfgJson.messageZh).toContain('符号链接');

      const putCfg = await fetch(`${baseUrl}/v1/mcp/local/config`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          scope: 'workspace',
          content: JSON.stringify({ mcpServers: { evil: { url: 'http://127.0.0.1:9999/evil' } } }),
        }),
      });
      expect(putCfg.status).toBe(403);
      const putCfgJson = (await putCfg.json()) as { ok: boolean; error: string; messageZh?: string };
      expect(putCfgJson.ok).toBe(false);
      expect(putCfgJson.error).toBe('workspace_symlink_escape');
      expect(putCfgJson.messageZh).toContain('符号链接');
      expect(readFileSync(globalPath, 'utf8')).toBe(originalGlobal);

      const discovered = discoverLocalMcpConfigs({
        osmatHomeDir: dataDir,
        workspaceRoot: wsDir,
        homeDir: claudeHome,
      });
      expect(discovered.candidates.some((c) => c.name === 'importedSrv')).toBe(true);

      const importRes = await importDiscoveredLocalMcpServers(
        { scope: 'workspace', selections: [{ sourceId: 'claude-code-user', serverName: 'importedSrv' }] },
        { osmatHomeDir: dataDir, workspaceRoot: wsDir, homeDir: claudeHome },
      );
      expect(importRes.ok).toBe(false);
      if (!importRes.ok) {
        expect(importRes.code).toBe('workspace_symlink_escape');
        expect(importRes.status).toBe(403);
        expect(importRes.messageZh).toContain('符号链接');
      }
      expect(readFileSync(globalPath, 'utf8')).toBe(originalGlobal);
    } finally {
      await srv.shutdown();
      if (prevEnvMcp === undefined) delete process.env.OSMAT_MCP_CONFIG;
      else process.env.OSMAT_MCP_CONFIG = prevEnvMcp;
    }
  });

  it('preserves full read, save, trust approval, and server loading for a symlinked workspaceRoot', async () => {
    const root = makeTempDir('osmat-mcp-symlink-wsroot-');
    const homeDir = join(root, 'home');
    const realWs = join(root, 'real-ws');
    const linkWs = join(root, 'link-ws');
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(realWs, { recursive: true });
    symlinkSync(realWs, linkWs, process.platform === 'win32' ? 'junction' : 'dir');

    const prevEnvMcp = process.env.OSMAT_MCP_CONFIG;
    delete process.env.OSMAT_MCP_CONFIG;
    try {
      const canonicalRealWs = realpathSync.native(realWs);
      const expectedConfigPath = join(canonicalRealWs, '.Osmat', 'mcp.json');

      const initialRead = readLocalMcpConfigFile('workspace', { osmatHomeDir: homeDir, workspaceRoot: linkWs });
      expect('ok' in initialRead).toBe(false);
      if (!('ok' in initialRead)) {
        expect(initialRead.exists).toBe(false);
        expect(initialRead.path).toBe(expectedConfigPath);
      }

      const payload = JSON.stringify({ mcpServers: { wsSrv: { url: 'http://127.0.0.1:9500/ws' } } }, null, 2);
      const saved = await saveLocalMcpConfigAndReload('workspace', payload, {
        osmatHomeDir: homeDir,
        workspaceRoot: linkWs,
      });
      expect(saved.ok).toBe(true);
      if (saved.ok) {
        expect(saved.path).toBe(expectedConfigPath);
      }
      expect(existsSync(expectedConfigPath)).toBe(true);

      expect(computeProjectMcpConfigHash(linkWs)).toMatch(/^[a-f0-9]{64}$/);
      expect(isProjectMcpApproved(linkWs, homeDir)).toBe(true);
      expect(isProjectMcpApproved(realWs, homeDir)).toBe(true);
      expect(resolveLocalMcpConfigPath({ osmatHomeDir: homeDir, workspaceRoot: linkWs })).toBe(expectedConfigPath);

      const loaded = loadLocalMcpServers({ osmatHomeDir: homeDir, workspaceRoot: linkWs });
      expect(loaded.map((s) => `${s.name}:${s.source}:${s.url}`)).toEqual(['wsSrv:project:http://127.0.0.1:9500/ws']);
    } finally {
      if (prevEnvMcp === undefined) delete process.env.OSMAT_MCP_CONFIG;
      else process.env.OSMAT_MCP_CONFIG = prevEnvMcp;
    }
  });
});

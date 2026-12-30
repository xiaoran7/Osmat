/**
 * Regression tests for workspace MCP symlink containment guard (`resolveSafeWorkspaceMcpConfigPath`).
 * Verifies fail-closed rejection of symlinked `.Osmat` / `.Osmat/mcp.json` (including dangling symlinks
 * and unexpected file types) across trust hashing, approval, read, status, save, import, HTTP routes,
 * and server loading, while preserving legitimate symlinked `workspaceRoot` compatibility.
 *
 * Author: Tanner
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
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
import {
  buildLocalMcpToolsRuntime,
  disposeLocalMcpPool,
  getLocalMcpPoolStats,
  loadLocalMcpServers,
  resolveLocalMcpConfigPath,
} from '../src/mcp-client.js';
import {
  approveProjectMcpConfig,
  canonicalizePath,
  canonicalizeWorkspaceMcpConfigPath,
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

function writeStdioCounterServer(scriptPath: string, spawnLogPath: string): void {
  writeFileSync(
    scriptPath,
    [
      "import { appendFileSync } from 'node:fs';",
      "import { createInterface } from 'node:readline';",
      `appendFileSync(${JSON.stringify(spawnLogPath)}, process.pid + '\\n', 'utf8');`,
      'const rl = createInterface({ input: process.stdin });',
      "rl.on('line', (line) => {",
      '  const msg = JSON.parse(line);',
      "  if (msg.method === 'initialize') {",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }) + '\\n');",
      "  } else if (msg.method === 'tools/list') {",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo_pid', description: 'Return PID' }] } }) + '\\n');",
      "  } else if (msg.method === 'tools/call') {",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `pid=${process.pid}` }] } }) + '\\n');",
      '  }',
      '});',
    ].join('\n'),
    'utf8',
  );
}

function readSpawnPids(spawnLogPath: string): number[] {
  try {
    return readFileSync(spawnLogPath, 'utf8')
      .split(/\r?\n/)
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch {
    return [];
  }
}

function readSpawnCount(spawnLogPath: string): number {
  return readSpawnPids(spawnLogPath).length;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  await disposeLocalMcpPool();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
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
          expect(trustRes.message).toContain('regular directory/file');
          expect(trustRes.messageZh).toContain('真实目录与常规文件');
          if (!guard.ok) {
            expect(trustRes.message).toBe(guard.message);
            expect(trustRes.messageZh).toBe(guard.messageZh);
            expect(trustRes.path).toBe(guard.path);
          }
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

      const trustHttp = await fetch(`${baseUrl}/v1/mcp/local/trust`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ approved: true }),
      });
      expect(trustHttp.status).toBe(403);
      const trustHttpJson = (await trustHttp.json()) as { ok: boolean; error: string; message?: string; messageZh?: string };
      expect(trustHttpJson.ok).toBe(false);
      expect(trustHttpJson.error).toBe('workspace_symlink_escape');
      expect(trustHttpJson.message).toContain('regular directory/file');
      expect(trustHttpJson.messageZh).toContain('真实目录与常规文件');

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
      expect(isProjectMcpApproved(linkWs, homeDir)).toBe(false);
      expect(isProjectMcpApproved(realWs, homeDir)).toBe(false);
      expect((await trustWorkspaceLocalMcpConfig(true, { osmatHomeDir: homeDir, workspaceRoot: linkWs })).ok).toBe(true);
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

  it('combines per-call trust check, canonical scope key, multi-home isolation, and pool eviction across revoke/edit/delete/symlink-replace', async () => {
    const root = makeTempDir('osmat-mcp-trust-evict-');
    const homeA = join(root, 'home-a');
    const homeB = join(root, 'home-b');
    const realWs = join(root, 'real-ws');
    const linkWs = join(root, 'link-ws');
    const externalDir = join(root, 'external');
    const sharedBaseCfg = join(root, 'shared-base.json');
    const serverScript = join(root, 'stdio-mcp.mjs');
    const spawnLog = join(root, 'spawns.log');

    mkdirSync(homeA, { recursive: true });
    mkdirSync(homeB, { recursive: true });
    mkdirSync(join(realWs, '.Osmat'), { recursive: true });
    mkdirSync(externalDir, { recursive: true });
    symlinkSync(realWs, linkWs, process.platform === 'win32' ? 'junction' : 'dir');
    writeStdioCounterServer(serverScript, spawnLog);
    writeFileSync(sharedBaseCfg, JSON.stringify({ mcpServers: {} }), 'utf8');

    const projectMcpPath = join(realWs, '.Osmat', 'mcp.json');
    const externalMcpPath = join(externalDir, 'mcp.json');
    const validConfig = JSON.stringify({
      mcpServers: { wsTool: { command: process.execPath, args: [serverScript] } },
    });
    writeFileSync(projectMcpPath, validConfig, 'utf8');
    writeFileSync(externalMcpPath, validConfig, 'utf8');

    expect(canonicalizePath(linkWs)).toBe(canonicalizePath(realWs));
    expect(canonicalizeWorkspaceMcpConfigPath(linkWs)).toBe(canonicalizeWorkspaceMcpConfigPath(realWs));

    const prevEnvMcp = process.env.OSMAT_MCP_CONFIG;
    process.env.OSMAT_MCP_CONFIG = sharedBaseCfg;
    try {
      // 1. Approve in Home A, warm via symlinked workspace root
      expect((await trustWorkspaceLocalMcpConfig(true, { osmatHomeDir: homeA, workspaceRoot: realWs })).ok).toBe(true);
      const runtime1 = buildLocalMcpToolsRuntime({ osmatHomeDir: homeA, workspaceRoot: linkWs });
      expect(runtime1).not.toBeNull();
      const warm1 = await runtime1!.execute({ name: 'local_mcp', input: { server: 'wsTool', action: 'call_tool', tool: 'echo_pid' } });
      expect(warm1?.ok).toBe(true);
      expect(getLocalMcpPoolStats().stdioCount).toBe(1);
      const spawns1 = readSpawnCount(spawnLog);

      // 2. Unapproved Home B sharing OSMAT_MCP_CONFIG does NOT evict Home A's pooled process
      expect(loadLocalMcpServers({ osmatHomeDir: homeB, workspaceRoot: realWs })).toEqual([]);
      expect(getLocalMcpPoolStats().stdioCount).toBe(1);

      // 3. Revoke via realWs evicts symlink-warmed process and blocks mid-run calls without re-spawn
      expect((await trustWorkspaceLocalMcpConfig(false, { osmatHomeDir: homeA, workspaceRoot: realWs })).ok).toBe(true);
      expect(getLocalMcpPoolStats().stdioCount).toBe(0);
      const blockedRevoke = await runtime1!.execute({ name: 'local_mcp', input: { server: 'wsTool', action: 'list_tools' } });
      expect(blockedRevoke?.ok).toBe(false);
      expect(blockedRevoke?.isError).toBe(true);
      expect(JSON.parse(blockedRevoke!.content)).toMatchObject({ ok: false, code: 'workspace_mcp_unapproved' });
      expect(readSpawnCount(spawnLog)).toBe(spawns1);

      // 4. Re-approve & warm, then edit .Osmat/mcp.json mid-run -> active call blocks & evicts without re-spawn
      expect(approveProjectMcpConfig(realWs, homeA).ok).toBe(true);
      const runtime2 = buildLocalMcpToolsRuntime({ osmatHomeDir: homeA, workspaceRoot: realWs });
      expect((await runtime2!.execute({ name: 'local_mcp', input: { server: 'wsTool', action: 'call_tool', tool: 'echo_pid' } }))?.ok).toBe(true);
      expect(getLocalMcpPoolStats().stdioCount).toBe(1);
      const spawnsBeforeEdit = readSpawnCount(spawnLog);
      writeFileSync(
        projectMcpPath,
        JSON.stringify({ mcpServers: { wsTool: { command: process.execPath, args: [serverScript, '--changed'] } } }),
        'utf8',
      );
      const blockedEdit = await runtime2!.execute({ name: 'local_mcp', input: { server: 'wsTool', action: 'call_tool', tool: 'echo_pid' } });
      expect(blockedEdit?.ok).toBe(false);
      expect(blockedEdit?.isError).toBe(true);
      expect(JSON.parse(blockedEdit!.content)).toMatchObject({ ok: false, code: 'workspace_mcp_unapproved' });
      expect(getLocalMcpPoolStats().stdioCount).toBe(0);
      expect(readSpawnCount(spawnLog)).toBe(spawnsBeforeEdit);

      // 5. Save updated config, re-approve & warm, then delete .Osmat/mcp.json -> reload evicts pooled process via canonical scopeKey
      expect((await saveLocalMcpConfigAndReload('workspace', validConfig, { osmatHomeDir: homeA, workspaceRoot: linkWs })).ok).toBe(true);
      expect((await trustWorkspaceLocalMcpConfig(true, { osmatHomeDir: homeA, workspaceRoot: linkWs })).ok).toBe(true);
      const runtime3 = buildLocalMcpToolsRuntime({ osmatHomeDir: homeA, workspaceRoot: realWs });
      expect((await runtime3!.execute({ name: 'local_mcp', input: { server: 'wsTool', action: 'call_tool', tool: 'echo_pid' } }))?.ok).toBe(true);
      expect(getLocalMcpPoolStats().stdioCount).toBe(1);
      rmSync(projectMcpPath);
      expect(loadLocalMcpServers({ osmatHomeDir: homeA, workspaceRoot: linkWs })).toEqual([]);
      expect(getLocalMcpPoolStats().stdioCount).toBe(0);

      // 6. Restore, approve & warm, then replace .Osmat/mcp.json with symlink -> both reload & mid-run call evict & block
      writeFileSync(projectMcpPath, validConfig, 'utf8');
      expect(approveProjectMcpConfig(realWs, homeA).ok).toBe(true);
      const runtime4 = buildLocalMcpToolsRuntime({ osmatHomeDir: homeA, workspaceRoot: realWs });
      expect((await runtime4!.execute({ name: 'local_mcp', input: { server: 'wsTool', action: 'call_tool', tool: 'echo_pid' } }))?.ok).toBe(true);
      expect(getLocalMcpPoolStats().stdioCount).toBe(1);
      const spawnsBeforeSymlink = readSpawnCount(spawnLog);

      rmSync(projectMcpPath);
      symlinkSync(externalMcpPath, projectMcpPath, 'file');
      expect(loadLocalMcpServers({ osmatHomeDir: homeA, workspaceRoot: realWs })).toEqual([]);
      expect(getLocalMcpPoolStats().stdioCount).toBe(0);

      const blockedSymlink = await runtime4!.execute({ name: 'local_mcp', input: { server: 'wsTool', action: 'call_tool', tool: 'echo_pid' } });
      expect(blockedSymlink?.ok).toBe(false);
      expect(blockedSymlink?.isError).toBe(true);
      expect(JSON.parse(blockedSymlink!.content)).toMatchObject({ ok: false, code: 'workspace_mcp_unapproved' });
      expect(getLocalMcpPoolStats().stdioCount).toBe(0);
      expect(readSpawnCount(spawnLog)).toBe(spawnsBeforeSymlink);

      await disposeLocalMcpPool();
      for (const pid of readSpawnPids(spawnLog)) {
        expect(isPidAlive(pid)).toBe(false);
      }
    } finally {
      if (prevEnvMcp === undefined) delete process.env.OSMAT_MCP_CONFIG;
      else process.env.OSMAT_MCP_CONFIG = prevEnvMcp;
    }
  });

  it('loads MCP config only once when workspace and global/env configs resolve to the same canonical file', () => {
    const root = makeTempDir('osmat-mcp-same-file-');
    const realWs = join(root, 'real-ws');
    const linkWs = join(root, 'link-ws');
    const homeDir = join(realWs, '.Osmat');
    const externalEnvLink = join(root, 'env-mcp-link.json');
    mkdirSync(homeDir, { recursive: true });
    symlinkSync(realWs, linkWs, process.platform === 'win32' ? 'junction' : 'dir');

    const sharedConfigPath = join(homeDir, 'mcp.json');
    writeFileSync(
      sharedConfigPath,
      JSON.stringify({ mcpServers: { sharedSrv: { url: 'http://127.0.0.1:9600/shared' } } }),
      'utf8',
    );
    symlinkSync(sharedConfigPath, externalEnvLink, 'file');

    const prevEnvMcp = process.env.OSMAT_MCP_CONFIG;
    delete process.env.OSMAT_MCP_CONFIG;
    try {
      // Even with workspace trust approved and allowProjectOverride enabled, same-file home+workspace loads once as 'home'.
      expect(approveProjectMcpConfig(realWs, homeDir).ok).toBe(true);
      const viaRealWs = loadLocalMcpServers({
        osmatHomeDir: homeDir,
        workspaceRoot: realWs,
        allowProjectOverride: true,
      });
      expect(viaRealWs).toHaveLength(1);
      expect(viaRealWs[0]).toMatchObject({ name: 'sharedSrv', source: 'home', url: 'http://127.0.0.1:9600/shared' });

      const viaLinkWs = loadLocalMcpServers({
        osmatHomeDir: homeDir,
        workspaceRoot: linkWs,
        allowProjectOverride: true,
      });
      expect(viaLinkWs).toHaveLength(1);
      expect(viaLinkWs[0]).toMatchObject({ name: 'sharedSrv', source: 'home', url: 'http://127.0.0.1:9600/shared' });

      // When OSMAT_MCP_CONFIG / configPath points via symlink to the same workspace mcp.json, it loads once as 'env'.
      const viaEnvLink = loadLocalMcpServers({
        configPath: externalEnvLink,
        osmatHomeDir: join(root, 'other-home'),
        workspaceRoot: linkWs,
        allowProjectOverride: true,
      });
      expect(viaEnvLink).toHaveLength(1);
      expect(viaEnvLink[0]).toMatchObject({ name: 'sharedSrv', source: 'env', url: 'http://127.0.0.1:9600/shared' });
    } finally {
      if (prevEnvMcp === undefined) delete process.env.OSMAT_MCP_CONFIG;
      else process.env.OSMAT_MCP_CONFIG = prevEnvMcp;
    }
  });
});

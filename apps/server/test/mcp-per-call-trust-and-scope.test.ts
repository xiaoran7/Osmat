import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { trustWorkspaceLocalMcpConfig } from '../src/local-mcp-management.js';
import {
  buildLocalMcpToolsRuntime,
  disposeLocalMcpPool,
  getLocalMcpPoolStats,
  loadLocalMcpServers,
} from '../src/mcp-client.js';
import { approveProjectMcpConfig, canonicalizePath, revokeProjectMcpConfig } from '../src/mcp-trust.js';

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
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo_pid', description: 'Return server PID' }] } }) + '\\n');",
      "  } else if (msg.method === 'tools/call') {",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `pid=${process.pid}` }] } }) + '\\n');",
      '  }',
      '});',
    ].join('\n'),
    'utf8',
  );
}

function readSpawnCount(spawnLogPath: string): number {
  try {
    return readFileSync(spawnLogPath, 'utf8')
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0).length;
  } catch {
    return 0;
  }
}

afterEach(async () => {
  await disposeLocalMcpPool();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  delete process.env.OSMAT_MCP_CONFIG;
  delete process.env.OSMAT_HOME;
});

describe('Per-call workspace MCP trust & canonical pool scope isolation', () => {
  it('canonicalizes existing symlinked paths and falls back to resolved path when missing', () => {
    const root = makeTempDir('osmat-mcp-canon-');
    const realDir = join(root, 'real-proj');
    const linkDir = join(root, 'link-proj');
    mkdirSync(realDir, { recursive: true });
    symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');

    expect(canonicalizePath(linkDir)).toBe(canonicalizePath(realDir));
    expect(canonicalizePath(join(root, 'does-not-exist', 'mcp.json'))).toContain('does-not-exist');
    expect(canonicalizePath('')).toBe('');
  });

  it('evicts symlink-warmed workspace MCP on realpath revoke, blocks mid-run calls without re-spawn, and isolates two homes sharing configPath', async () => {
    const root = makeTempDir('osmat-mcp-trust-iso-');
    const homeA = join(root, 'home-a');
    const homeB = join(root, 'home-b');
    const realProj = join(root, 'proj-real');
    const linkProj = join(root, 'proj-link');
    const sharedBaseCfg = join(root, 'shared-base-mcp.json');
    const serverScript = join(root, 'stdio-mcp.mjs');
    const spawnLog = join(root, 'spawns.log');

    mkdirSync(homeA, { recursive: true });
    mkdirSync(homeB, { recursive: true });
    mkdirSync(join(realProj, '.Osmat'), { recursive: true });
    symlinkSync(realProj, linkProj, process.platform === 'win32' ? 'junction' : 'dir');
    writeStdioCounterServer(serverScript, spawnLog);

    writeFileSync(sharedBaseCfg, JSON.stringify({ mcpServers: {} }), 'utf8');
    process.env.OSMAT_MCP_CONFIG = sharedBaseCfg;
    const projectMcpPath = join(realProj, '.Osmat', 'mcp.json');
    writeFileSync(
      projectMcpPath,
      JSON.stringify({
        mcpServers: {
          wsTool: { command: process.execPath, args: [serverScript] },
        },
      }),
      'utf8',
    );

    // 1. Add & approve workspace MCP server in Home A, then warm via symlinked workspace root
    const approveRes = await trustWorkspaceLocalMcpConfig(true, {
      osmatHomeDir: homeA,
      workspaceRoot: realProj,
    });
    expect(approveRes.ok).toBe(true);

    const activeRuntime = buildLocalMcpToolsRuntime({
      osmatHomeDir: homeA,
      workspaceRoot: linkProj,
    });
    expect(activeRuntime).not.toBeNull();

    const warmCall = await activeRuntime!.execute({
      name: 'local_mcp',
      input: { server: 'wsTool', action: 'call_tool', tool: 'echo_pid' },
    });
    expect(warmCall?.ok).toBe(true);
    expect(warmCall?.content).toMatch(/^pid=\d+$/);
    expect(getLocalMcpPoolStats().stdioCount).toBe(1);
    const spawnsAfterWarm = readSpawnCount(spawnLog);

    // 2. Unapproved Home B loads the same project via shared OSMAT_MCP_CONFIG and explicit configPath:
    //    must NOT evict Home A's live approved workspace MCP process (crossProjectLeakCount = 0)
    expect(loadLocalMcpServers({ osmatHomeDir: homeB, workspaceRoot: realProj })).toEqual([]);
    expect(loadLocalMcpServers({ osmatHomeDir: homeB, workspaceRoot: realProj, configPath: sharedBaseCfg })).toEqual([]);
    expect(getLocalMcpPoolStats().stdioCount).toBe(1);

    // Verify Home A still reuses its live pooled process without re-spawning
    const reusedCall = await activeRuntime!.execute({
      name: 'local_mcp',
      input: { server: 'wsTool', action: 'call_tool', tool: 'echo_pid' },
    });
    expect(reusedCall?.ok).toBe(true);
    expect(reusedCall?.content).toBe(warmCall?.content);
    expect(readSpawnCount(spawnLog)).toBe(spawnsAfterWarm);

    // 3. Revoke trust via realProj path: canonical scopeKey matches symlink-warmed scope
    //    and evicts the pooled process immediately (symlinkLeakedCount = 0)
    const revokeRes = await trustWorkspaceLocalMcpConfig(false, {
      osmatHomeDir: homeA,
      workspaceRoot: realProj,
    });
    expect(revokeRes.ok).toBe(true);
    expect(getLocalMcpPoolStats().stdioCount).toBe(0);

    // 4. Mid-run local_mcp calls (both list_tools & call_tool) on the active runtime are blocked
    //    and spawn zero orphaned pooled processes
    const blockedList = await activeRuntime!.execute({
      name: 'local_mcp',
      input: { server: 'wsTool', action: 'list_tools' },
    });
    expect(blockedList?.ok).toBe(false);
    expect(blockedList?.isError).toBe(true);
    expect(JSON.parse(blockedList!.content)).toMatchObject({
      ok: false,
      server: 'wsTool',
      source: 'project',
      code: 'workspace_mcp_unapproved',
    });

    const blockedCall = await activeRuntime!.execute({
      name: 'local_mcp',
      input: { server: 'wsTool', action: 'call_tool', tool: 'echo_pid' },
    });
    expect(blockedCall?.ok).toBe(false);
    expect(blockedCall?.isError).toBe(true);
    expect(JSON.parse(blockedCall!.content)).toMatchObject({
      ok: false,
      server: 'wsTool',
      source: 'project',
      code: 'workspace_mcp_unapproved',
    });

    expect(getLocalMcpPoolStats().stdioCount).toBe(0);
    expect(readSpawnCount(spawnLog)).toBe(spawnsAfterWarm);
  });

  it('evicts and blocks an active runtime when .Osmat/mcp.json is edited or revoked directly mid-run', async () => {
    const root = makeTempDir('osmat-mcp-midrun-edit-');
    const home = join(root, 'home');
    const proj = join(root, 'proj');
    const serverScript = join(root, 'stdio-mcp.mjs');
    const spawnLog = join(root, 'spawns.log');

    mkdirSync(home, { recursive: true });
    mkdirSync(join(proj, '.Osmat'), { recursive: true });
    writeStdioCounterServer(serverScript, spawnLog);

    const projectMcpPath = join(proj, '.Osmat', 'mcp.json');
    writeFileSync(
      projectMcpPath,
      JSON.stringify({ mcpServers: { wsTool: { command: process.execPath, args: [serverScript] } } }),
      'utf8',
    );
    expect(approveProjectMcpConfig(proj, home).ok).toBe(true);

    const runtime = buildLocalMcpToolsRuntime({ osmatHomeDir: home, workspaceRoot: proj });
    expect(runtime).not.toBeNull();

    const first = await runtime!.execute({
      name: 'local_mcp',
      input: { server: 'wsTool', action: 'list_tools' },
    });
    expect(first?.ok).toBe(true);
    expect(getLocalMcpPoolStats().stdioCount).toBe(1);
    const spawnsBeforeEdit = readSpawnCount(spawnLog);

    // Mutate .Osmat/mcp.json mid-run without calling trustWorkspaceLocalMcpConfig
    writeFileSync(
      projectMcpPath,
      JSON.stringify({ mcpServers: { wsTool: { command: process.execPath, args: [serverScript, '--changed'] } } }),
      'utf8',
    );

    const blockedAfterEdit = await runtime!.execute({
      name: 'local_mcp',
      input: { server: 'wsTool', action: 'call_tool', tool: 'echo_pid' },
    });
    expect(blockedAfterEdit?.ok).toBe(false);
    expect(blockedAfterEdit?.isError).toBe(true);
    expect(JSON.parse(blockedAfterEdit!.content).error).toContain('.Osmat/mcp.json');
    expect(getLocalMcpPoolStats().stdioCount).toBe(0);
    expect(readSpawnCount(spawnLog)).toBe(spawnsBeforeEdit);

    // Re-approve, re-warm, then revoke directly via revokeProjectMcpConfig (without probe reload)
    expect(approveProjectMcpConfig(proj, home).ok).toBe(true);
    const runtime2 = buildLocalMcpToolsRuntime({ osmatHomeDir: home, workspaceRoot: proj });
    const warmed2 = await runtime2!.execute({
      name: 'local_mcp',
      input: { server: 'wsTool', action: 'call_tool', tool: 'echo_pid' },
    });
    expect(warmed2?.ok).toBe(true);
    expect(getLocalMcpPoolStats().stdioCount).toBe(1);

    expect(revokeProjectMcpConfig(proj, home)).toBe(true);
    const blockedAfterDirectRevoke = await runtime2!.execute({
      name: 'local_mcp',
      input: { server: 'wsTool', action: 'list_tools' },
    });
    expect(blockedAfterDirectRevoke?.ok).toBe(false);
    expect(blockedAfterDirectRevoke?.isError).toBe(true);
    expect(getLocalMcpPoolStats().stdioCount).toBe(0);
  });
});

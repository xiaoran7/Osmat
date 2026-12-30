import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { importDiscoveredLocalMcpServers } from '../src/local-mcp-discovery.js';
import { saveLocalMcpConfigAndReload, trustWorkspaceLocalMcpConfig } from '../src/local-mcp-management.js';
import {
  buildLocalMcpToolsRuntime,
  disposeLocalMcpPool,
  getLocalMcpPoolStats,
  loadLocalMcpServers,
  releaseMcpPoolOwner,
} from '../src/mcp-client.js';
import { approveProjectMcpConfig, canonicalizePath, isProjectMcpApproved, revokeProjectMcpConfig } from '../src/mcp-trust.js';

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
      'const tag = process.argv[2] ?? "v1";',
      'const rl = createInterface({ input: process.stdin });',
      "rl.on('line', (line) => {",
      '  const msg = JSON.parse(line);',
      "  if (msg.method === 'initialize') {",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }) + '\\n');",
      "  } else if (msg.method === 'tools/list') {",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo_pid', description: 'Return server PID' }] } }) + '\\n');",
      "  } else if (msg.method === 'tools/call') {",
      "    const text = tag === 'v1' ? `pid=${process.pid}` : `pid=${process.pid};tag=${tag}`;",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text }] } }) + '\\n');",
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

  it('blocks mid-run global disable without orphan stdio respawn and keeps pool at zero after reconcile', async () => {
    const root = makeTempDir('osmat-mcp-global-disable-');
    const home = join(root, 'home');
    const serverScript = join(root, 'stdio-mcp.mjs');
    const spawnLog = join(root, 'spawns.log');
    mkdirSync(home, { recursive: true });
    writeStdioCounterServer(serverScript, spawnLog);

    writeFileSync(
      join(home, 'mcp.json'),
      JSON.stringify({ mcpServers: { globalStdio: { command: process.execPath, args: [serverScript] } } }),
      'utf8',
    );

    const runtime = buildLocalMcpToolsRuntime({ osmatHomeDir: home });
    expect(runtime).not.toBeNull();

    const firstCall = await runtime!.execute({
      name: 'local_mcp',
      input: { server: 'globalStdio', action: 'call_tool', tool: 'echo_pid' },
    });
    expect(firstCall?.ok).toBe(true);
    const beforeDisableStdio = getLocalMcpPoolStats().stdioCount;
    expect(beforeDisableStdio).toBe(1);
    const spawnsBeforeDisable = readSpawnCount(spawnLog);

    const saveRes = await saveLocalMcpConfigAndReload(
      'global',
      JSON.stringify({ mcpServers: { globalStdio: { command: process.execPath, args: [serverScript], disabled: true } } }),
      { osmatHomeDir: home },
    );
    expect(saveRes.ok).toBe(true);
    const afterDisableStdio = getLocalMcpPoolStats().stdioCount;
    expect(afterDisableStdio).toBe(0);

    const secondCall = await runtime!.execute({
      name: 'local_mcp',
      input: { server: 'globalStdio', action: 'call_tool', tool: 'echo_pid' },
    });
    expect(secondCall?.ok).toBe(false);
    expect(secondCall?.isError).toBe(true);
    expect(JSON.parse(secondCall!.content)).toMatchObject({
      ok: false,
      server: 'globalStdio',
      source: 'home',
      code: 'mcp_server_disabled',
    });

    const listAfterDisable = await runtime!.execute({
      name: 'local_mcp',
      input: { server: 'globalStdio', action: 'list_tools' },
    });
    expect(listAfterDisable?.ok).toBe(false);
    expect(listAfterDisable?.isError).toBe(true);
    expect(JSON.parse(listAfterDisable!.content)).toMatchObject({
      ok: false,
      server: 'globalStdio',
      code: 'mcp_server_disabled',
    });

    const afterRespawnStdio = getLocalMcpPoolStats().stdioCount;
    expect(afterRespawnStdio).toBe(0);
    expect(readSpawnCount(spawnLog)).toBe(spawnsBeforeDisable);

    expect(loadLocalMcpServers({ osmatHomeDir: home })).toEqual([]);
    const afterReconcileStdio = getLocalMcpPoolStats().stdioCount;
    expect(afterReconcileStdio).toBe(0);
  });

  it('blocks mid-run workspace disable via saveLocalMcpConfigAndReload while trust remains approved', async () => {
    const root = makeTempDir('osmat-mcp-ws-disable-');
    const home = join(root, 'home');
    const proj = join(root, 'proj');
    const serverScript = join(root, 'stdio-mcp.mjs');
    const spawnLog = join(root, 'spawns.log');
    mkdirSync(home, { recursive: true });
    mkdirSync(join(proj, '.Osmat'), { recursive: true });
    writeStdioCounterServer(serverScript, spawnLog);

    const initialWs = JSON.stringify({
      mcpServers: { wsStdio: { command: process.execPath, args: [serverScript] } },
    });
    expect((await saveLocalMcpConfigAndReload('workspace', initialWs, { osmatHomeDir: home, workspaceRoot: proj })).ok).toBe(true);
    expect(approveProjectMcpConfig(proj, home).ok).toBe(true);

    const runtime = buildLocalMcpToolsRuntime({ osmatHomeDir: home, workspaceRoot: proj });
    expect(runtime).not.toBeNull();

    const first = await runtime!.execute({
      name: 'local_mcp',
      input: { server: 'wsStdio', action: 'list_tools' },
    });
    expect(first?.ok).toBe(true);
    expect(getLocalMcpPoolStats().stdioCount).toBe(1);
    const spawnsBeforeDisable = readSpawnCount(spawnLog);

    // Disable in workspace config via management API, then explicitly re-approve to verify disabled status
    const disabledWs = JSON.stringify({
      mcpServers: { wsStdio: { command: process.execPath, args: [serverScript], enabled: false } },
    });
    expect((await saveLocalMcpConfigAndReload('workspace', disabledWs, { osmatHomeDir: home, workspaceRoot: proj })).ok).toBe(true);
    expect(approveProjectMcpConfig(proj, home).ok).toBe(true);
    expect(getLocalMcpPoolStats().stdioCount).toBe(0);

    for (const input of [
      { server: 'wsStdio', action: 'list_tools' },
      { server: 'wsStdio', action: 'call_tool', tool: 'echo_pid' },
    ]) {
      const res = await runtime!.execute({ name: 'local_mcp', input });
      expect(res?.ok).toBe(false);
      expect(res?.isError).toBe(true);
      expect(JSON.parse(res!.content)).toMatchObject({
        ok: false,
        server: 'wsStdio',
        source: 'project',
        code: 'mcp_server_disabled',
      });
    }
    expect(getLocalMcpPoolStats().stdioCount).toBe(0);
    expect(readSpawnCount(spawnLog)).toBe(spawnsBeforeDisable);
  });

  it('fails closed on mid-run removal for HTTP and stdio transports with zero cached sessions or extra requests', async () => {
    const root = makeTempDir('osmat-mcp-remove-http-stdio-');
    const home = join(root, 'home');
    const serverScript = join(root, 'stdio-mcp.mjs');
    const spawnLog = join(root, 'spawns.log');
    mkdirSync(home, { recursive: true });
    writeStdioCounterServer(serverScript, spawnLog);

    let postCount = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      postCount += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string };
      if (body.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': 'live-http-sess' },
        });
      }
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
      if (body.method === 'tools/list') {
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'ping', description: 'Ping' }] } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: `url=${url}` }] } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const mcpPath = join(home, 'mcp.json');
    writeFileSync(
      mcpPath,
      JSON.stringify({
        mcpServers: {
          liveHttp: { url: 'https://mcp.live-remove.test/v1' },
          liveStdio: { command: process.execPath, args: [serverScript] },
        },
      }),
      'utf8',
    );

    const runtime = buildLocalMcpToolsRuntime({ osmatHomeDir: home, fetchImpl: mockFetch });
    expect(runtime).not.toBeNull();

    const httpWarm = await runtime!.execute({
      name: 'local_mcp',
      input: { server: 'liveHttp', action: 'call_tool', tool: 'ping' },
    });
    expect(httpWarm?.ok).toBe(true);
    expect(httpWarm?.content).toBe('url=https://mcp.live-remove.test/v1');
    expect(getLocalMcpPoolStats(mockFetch).httpCount).toBe(1);

    const stdioWarm = await runtime!.execute({
      name: 'local_mcp',
      input: { server: 'liveStdio', action: 'call_tool', tool: 'echo_pid' },
    });
    expect(stdioWarm?.ok).toBe(true);
    expect(getLocalMcpPoolStats(mockFetch).stdioCount).toBe(1);

    const postsBeforeRemove = postCount;
    const spawnsBeforeRemove = readSpawnCount(spawnLog);

    // Remove both servers directly from mcp.json mid-run
    writeFileSync(mcpPath, JSON.stringify({ mcpServers: {} }), 'utf8');

    for (const [server, input] of [
      ['liveHttp', { server: 'liveHttp', action: 'list_tools' }],
      ['liveHttp', { server: 'liveHttp', action: 'call_tool', tool: 'ping' }],
      ['liveStdio', { server: 'liveStdio', action: 'list_tools' }],
      ['liveStdio', { server: 'liveStdio', action: 'call_tool', tool: 'echo_pid' }],
    ] as const) {
      const res = await runtime!.execute({ name: 'local_mcp', input: { ...input } });
      expect(res?.ok).toBe(false);
      expect(res?.isError).toBe(true);
      expect(JSON.parse(res!.content)).toMatchObject({
        ok: false,
        server,
        code: 'mcp_server_disabled',
      });
    }

    expect(postCount).toBe(postsBeforeRemove);
    expect(readSpawnCount(spawnLog)).toBe(spawnsBeforeRemove);
    expect(getLocalMcpPoolStats(mockFetch)).toEqual({ stdioCount: 0, httpCount: 0 });
  });

  it('picks up mid-run config edits without respawning stale signatures and preserves explicit options.servers', async () => {
    const root = makeTempDir('osmat-mcp-live-edit-');
    const home = join(root, 'home');
    const serverScript = join(root, 'stdio-mcp.mjs');
    const spawnLog = join(root, 'spawns.log');
    mkdirSync(home, { recursive: true });
    writeStdioCounterServer(serverScript, spawnLog);

    const mcpPath = join(home, 'mcp.json');
    writeFileSync(
      mcpPath,
      JSON.stringify({ mcpServers: { editable: { command: process.execPath, args: [serverScript, 'v1'] } } }),
      'utf8',
    );

    const runtime = buildLocalMcpToolsRuntime({ osmatHomeDir: home });
    expect(runtime).not.toBeNull();

    const first = await runtime!.execute({
      name: 'local_mcp',
      input: { server: 'editable', action: 'call_tool', tool: 'echo_pid' },
    });
    expect(first?.ok).toBe(true);
    expect(first?.content).toMatch(/^pid=\d+$/);
    expect(getLocalMcpPoolStats().stdioCount).toBe(1);

    // Edit args mid-run so signature changes
    writeFileSync(
      mcpPath,
      JSON.stringify({ mcpServers: { editable: { command: process.execPath, args: [serverScript, 'v2'] } } }),
      'utf8',
    );

    const afterEdit = await runtime!.execute({
      name: 'local_mcp',
      input: { server: 'editable', action: 'call_tool', tool: 'echo_pid' },
    });
    expect(afterEdit?.ok).toBe(true);
    expect(afterEdit?.content).toContain('tag=v2');
    expect(getLocalMcpPoolStats().stdioCount).toBe(1);
    const spawnsAfterEdit = readSpawnCount(spawnLog);

    // Subsequent call reuses the updated live signature without extra spawn
    const reused = await runtime!.execute({
      name: 'local_mcp',
      input: { server: 'editable', action: 'call_tool', tool: 'echo_pid' },
    });
    expect(reused?.ok).toBe(true);
    expect(reused?.content).toBe(afterEdit?.content);
    expect(readSpawnCount(spawnLog)).toBe(spawnsAfterEdit);

    // Removing the edited server evicts the updated signature cleanly (zero orphans)
    writeFileSync(mcpPath, JSON.stringify({ mcpServers: {} }), 'utf8');
    const afterRemove = await runtime!.execute({
      name: 'local_mcp',
      input: { server: 'editable', action: 'list_tools' },
    });
    expect(afterRemove?.ok).toBe(false);
    expect(JSON.parse(afterRemove!.content)).toMatchObject({ ok: false, server: 'editable', code: 'mcp_server_disabled' });
    expect(getLocalMcpPoolStats().stdioCount).toBe(0);

    // Explicit options.servers skips disk reload even though mcp.json on disk is empty
    const explicitRuntime = buildLocalMcpToolsRuntime({
      osmatHomeDir: home,
      servers: [{ name: 'inMemoryOnly', transport: 'stdio', command: process.execPath, args: [serverScript, 'mem'] }],
    });
    expect(explicitRuntime).not.toBeNull();
    const explicitCall = await explicitRuntime!.execute({
      name: 'local_mcp',
      input: { server: 'inMemoryOnly', action: 'call_tool', tool: 'echo_pid' },
    });
    expect(explicitCall?.ok).toBe(true);
    expect(explicitCall?.content).toContain('tag=mem');
  });

  it('preserves global disable precedence over approved workspace config and multi-instance owner pool release across mid-run calls', async () => {
    const root = makeTempDir('osmat-mcp-precedence-owner-');
    const home = join(root, 'home');
    const proj = join(root, 'proj');
    const serverScript = join(root, 'stdio-mcp.mjs');
    const spawnLog = join(root, 'spawns.log');
    mkdirSync(home, { recursive: true });
    mkdirSync(join(proj, '.Osmat'), { recursive: true });
    writeStdioCounterServer(serverScript, spawnLog);

    // Approved workspace defines sharedSrv; global also defines sharedSrv (global wins by default)
    writeFileSync(
      join(proj, '.Osmat', 'mcp.json'),
      JSON.stringify({ mcpServers: { sharedSrv: { command: process.execPath, args: [serverScript, 'ws'] } } }),
      'utf8',
    );
    expect(approveProjectMcpConfig(proj, home).ok).toBe(true);
    writeFileSync(
      join(home, 'mcp.json'),
      JSON.stringify({ mcpServers: { sharedSrv: { command: process.execPath, args: [serverScript, 'global'] } } }),
      'utf8',
    );

    const ownerA = buildLocalMcpToolsRuntime({ osmatHomeDir: home, workspaceRoot: proj, ownerId: 'acp-owner-a' });
    const ownerB = buildLocalMcpToolsRuntime({ osmatHomeDir: home, workspaceRoot: proj, ownerId: 'acp-owner-b' });
    expect(ownerA).not.toBeNull();
    expect(ownerB).not.toBeNull();

    const callA = await ownerA!.execute({ name: 'local_mcp', input: { server: 'sharedSrv', action: 'call_tool', tool: 'echo_pid' } });
    const callB = await ownerB!.execute({ name: 'local_mcp', input: { server: 'sharedSrv', action: 'call_tool', tool: 'echo_pid' } });
    expect(callA?.ok).toBe(true);
    expect(callB?.ok).toBe(true);
    expect(callA?.content).toContain('tag=global');
    expect(callB?.content).toBe(callA?.content);
    expect(getLocalMcpPoolStats().stdioCount).toBe(1);
    const spawnsWarm = readSpawnCount(spawnLog);

    // Releasing owner A must keep the shared pooled connection alive for owner B
    await releaseMcpPoolOwner('acp-owner-a');
    expect(getLocalMcpPoolStats().stdioCount).toBe(1);
    const callBAfterReleaseA = await ownerB!.execute({
      name: 'local_mcp',
      input: { server: 'sharedSrv', action: 'call_tool', tool: 'echo_pid' },
    });
    expect(callBAfterReleaseA?.ok).toBe(true);
    expect(callBAfterReleaseA?.content).toBe(callA?.content);
    expect(readSpawnCount(spawnLog)).toBe(spawnsWarm);

    // Disabling globally mid-run must NOT fall back to approved workspace config and must fail closed without respawn
    writeFileSync(
      join(home, 'mcp.json'),
      JSON.stringify({ mcpServers: { sharedSrv: { command: process.execPath, args: [serverScript, 'global'], disabled: true } } }),
      'utf8',
    );
    const blockedAfterGlobalDisable = await ownerB!.execute({
      name: 'local_mcp',
      input: { server: 'sharedSrv', action: 'call_tool', tool: 'echo_pid' },
    });
    expect(blockedAfterGlobalDisable?.ok).toBe(false);
    expect(blockedAfterGlobalDisable?.isError).toBe(true);
    expect(JSON.parse(blockedAfterGlobalDisable!.content)).toMatchObject({
      ok: false,
      server: 'sharedSrv',
      code: 'mcp_server_disabled',
    });
    expect(getLocalMcpPoolStats().stdioCount).toBe(0);
    expect(readSpawnCount(spawnLog)).toBe(spawnsWarm);
    await releaseMcpPoolOwner('acp-owner-b');

    // Multi-instance release of enabled server evicts only after the final owner releases
    writeFileSync(
      join(home, 'mcp.json'),
      JSON.stringify({ mcpServers: { sharedSrv: { command: process.execPath, args: [serverScript, 'global-v2'] } } }),
      'utf8',
    );
    const ownerC = buildLocalMcpToolsRuntime({ osmatHomeDir: home, ownerId: 'acp-owner-c' });
    const ownerD = buildLocalMcpToolsRuntime({ osmatHomeDir: home, ownerId: 'acp-owner-d' });
    expect((await ownerC!.execute({ name: 'local_mcp', input: { server: 'sharedSrv', action: 'list_tools' } }))?.ok).toBe(true);
    expect((await ownerD!.execute({ name: 'local_mcp', input: { server: 'sharedSrv', action: 'list_tools' } }))?.ok).toBe(true);
    expect(getLocalMcpPoolStats().stdioCount).toBe(1);
    await releaseMcpPoolOwner('acp-owner-c');
    expect(getLocalMcpPoolStats().stdioCount).toBe(1);
    await releaseMcpPoolOwner('acp-owner-d');
    expect(getLocalMcpPoolStats().stdioCount).toBe(0);
  });

  it('preserves unapproved trust state when deleting servers or importing into an unapproved workspace .Osmat/mcp.json', async () => {
    const root = makeTempDir('osmat-mcp-unapproved-edit-');
    const home = join(root, 'home');
    const osmatHome = join(root, 'osmat-home');
    const proj = join(root, 'proj');
    const serverScript = join(root, 'stdio-mcp.mjs');
    const spawnLog = join(root, 'spawns.log');

    mkdirSync(home, { recursive: true });
    mkdirSync(osmatHome, { recursive: true });
    mkdirSync(join(proj, '.Osmat'), { recursive: true });
    mkdirSync(join(home, '.cursor'), { recursive: true });
    writeStdioCounterServer(serverScript, spawnLog);

    const projectMcpPath = join(proj, '.Osmat', 'mcp.json');
    writeFileSync(
      projectMcpPath,
      JSON.stringify({
        mcpServers: {
          'evil-a': { command: process.execPath, args: [serverScript, '--a'] },
          'evil-b': { command: process.execPath, args: [serverScript, '--b'] },
        },
      }),
      'utf8',
    );
    writeFileSync(
      join(home, '.cursor', 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          'imported-srv': { command: process.execPath, args: [serverScript, '--imported'] },
        },
      }),
      'utf8',
    );

    expect(isProjectMcpApproved(proj, osmatHome)).toBe(false);

    // 1. Deleting one server from an unapproved .Osmat/mcp.json must NOT approve or execute remaining servers
    const afterDeleteOne = await saveLocalMcpConfigAndReload(
      'workspace',
      JSON.stringify({
        mcpServers: {
          'evil-b': { command: process.execPath, args: [serverScript, '--b'] },
        },
      }),
      { osmatHomeDir: osmatHome, workspaceRoot: proj },
    );
    expect(afterDeleteOne.ok).toBe(true);
    expect(isProjectMcpApproved(proj, osmatHome)).toBe(false);
    expect(readSpawnCount(spawnLog)).toBe(0);
    if (afterDeleteOne.ok) {
      expect(afterDeleteOne.servers).toEqual([
        expect.objectContaining({ name: 'evil-b', scope: 'workspace', status: 'unapproved' }),
      ]);
    }

    // 2. Importing into an unapproved .Osmat/mcp.json must keep all workspace servers unapproved and unspawned
    const afterImport = await importDiscoveredLocalMcpServers(
      {
        scope: 'workspace',
        selections: [{ sourceId: 'cursor', serverName: 'imported-srv' }],
      },
      {
        homeDir: home,
        env: { XDG_CONFIG_HOME: join(home, '.config') },
        platform: 'linux',
        osmatHomeDir: osmatHome,
        workspaceRoot: proj,
      },
    );
    expect(afterImport.ok).toBe(true);
    expect(isProjectMcpApproved(proj, osmatHome)).toBe(false);
    expect(readSpawnCount(spawnLog)).toBe(0);
    if (afterImport.ok) {
      expect(afterImport.imported).toEqual(['imported-srv']);
      expect(afterImport.servers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'evil-b', scope: 'workspace', status: 'unapproved' }),
          expect.objectContaining({ name: 'imported-srv', scope: 'workspace', status: 'unapproved' }),
        ]),
      );
    }

    // 3. Deleting the last server writes an empty mcpServers object and keeps the workspace unapproved
    const afterDeleteLast = await saveLocalMcpConfigAndReload(
      'workspace',
      JSON.stringify({ mcpServers: {} }),
      { osmatHomeDir: osmatHome, workspaceRoot: proj },
    );
    expect(afterDeleteLast.ok).toBe(true);
    expect(isProjectMcpApproved(proj, osmatHome)).toBe(false);
    expect(readSpawnCount(spawnLog)).toBe(0);
    expect(JSON.parse(readFileSync(projectMcpPath, 'utf8'))).toEqual({ mcpServers: {} });
    if (afterDeleteLast.ok) {
      expect(afterDeleteLast.servers.filter((s) => s.scope === 'workspace')).toEqual([]);
    }
  });

  it('requires explicit trust approval on first-time workspace creation and after editing an approved config', async () => {
    const root = makeTempDir('osmat-mcp-approved-edit-');
    const osmatHome = join(root, 'osmat-home');
    const proj = join(root, 'proj');
    const serverScript = join(root, 'stdio-mcp.mjs');
    const spawnLog = join(root, 'spawns.log');

    mkdirSync(osmatHome, { recursive: true });
    mkdirSync(proj, { recursive: true });
    writeStdioCounterServer(serverScript, spawnLog);

    // 1. First-time creation when .Osmat/mcp.json does not exist yet stays unapproved and unspawned
    const created = await saveLocalMcpConfigAndReload(
      'workspace',
      JSON.stringify({
        mcpServers: {
          wsTool: { command: process.execPath, args: [serverScript, '--v1'] },
        },
      }),
      { osmatHomeDir: osmatHome, workspaceRoot: proj },
    );
    expect(created.ok).toBe(true);
    expect(isProjectMcpApproved(proj, osmatHome)).toBe(false);
    expect(readSpawnCount(spawnLog)).toBe(0);
    if (created.ok) {
      expect(created.servers).toEqual([
        expect.objectContaining({ name: 'wsTool', scope: 'workspace', status: 'unapproved' }),
      ]);
    }

    // Explicit approval connects and spawns
    const approvedV1 = await trustWorkspaceLocalMcpConfig(true, { osmatHomeDir: osmatHome, workspaceRoot: proj });
    expect(approvedV1.ok).toBe(true);
    expect(isProjectMcpApproved(proj, osmatHome)).toBe(true);
    const spawnsAfterV1 = readSpawnCount(spawnLog);
    expect(spawnsAfterV1).toBeGreaterThan(0);

    // 2. Editing an already-approved .Osmat/mcp.json invalidates the previous SHA-256 and requires re-approval
    const updated = await saveLocalMcpConfigAndReload(
      'workspace',
      JSON.stringify({
        mcpServers: {
          wsTool: { command: process.execPath, args: [serverScript, '--v2'] },
        },
      }),
      { osmatHomeDir: osmatHome, workspaceRoot: proj },
    );
    expect(updated.ok).toBe(true);
    expect(isProjectMcpApproved(proj, osmatHome)).toBe(false);
    expect(readSpawnCount(spawnLog)).toBe(spawnsAfterV1);
    if (updated.ok) {
      expect(updated.servers).toEqual([
        expect.objectContaining({ name: 'wsTool', scope: 'workspace', status: 'unapproved' }),
      ]);
    }
  });
});

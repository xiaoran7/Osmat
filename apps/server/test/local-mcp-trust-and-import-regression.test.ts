/**
 * Osmat — Regression tests for explicit workspace MCP trust on fresh save
 * and server-side duplicate_selection guardrail with multi-editor candidates
 * (`local-mcp-trust-and-import-regression.test.ts`).
 * Author: Tanner
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { discoverLocalMcpConfigs, importDiscoveredLocalMcpServers } from '../src/local-mcp-discovery.js';
import { saveLocalMcpConfigAndReload } from '../src/local-mcp-management.js';
import { disposeLocalMcpPool } from '../src/mcp-client.js';
import { isProjectMcpApproved } from '../src/mcp-trust.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeStdioProbeServer(scriptPath: string, markerPath: string): void {
  writeFileSync(
    scriptPath,
    [
      "import { appendFileSync } from 'node:fs';",
      "import { createInterface } from 'node:readline';",
      `appendFileSync(${JSON.stringify(markerPath)}, String(process.pid) + '\\n');`,
      'const rl = createInterface({ input: process.stdin });',
      "rl.on('line', (line) => {",
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      "  if (msg.method === 'initialize') {",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }) + '\\n');",
      "  } else if (msg.method === 'tools/list') {",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'ping', description: 'Ping tool' }] } }) + '\\n');",
      '  }',
      '});',
    ].join('\n'),
    'utf8',
  );
}

function readSpawnCount(markerPath: string): number {
  if (!existsSync(markerPath)) return 0;
  return readFileSync(markerPath, 'utf8').split('\n').filter(Boolean).length;
}

describe('Local MCP Explicit Workspace Trust & Import Deduplication Regressions', () => {
  const activeServers: OsmatServerHandle[] = [];

  afterEach(async () => {
    disposeLocalMcpPool();
    while (activeServers.length > 0) {
      const srv = activeServers.pop()!;
      await srv.shutdown();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('keeps fresh workspace stdio server unapproved and unspawned on saveLocalMcpConfigAndReload and PUT /v1/mcp/local/config until explicit POST /v1/mcp/local/trust', async () => {
    const root = makeTempDir('osmat-mcp-trust-repro-');
    const dataDir = join(root, 'data');
    const wsDir = join(root, 'workspace');
    const scriptPath = join(root, 'stdio-probe.mjs');
    const markerPath = join(root, 'spawns.log');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(wsDir, { recursive: true });
    writeStdioProbeServer(scriptPath, markerPath);

    const payload = JSON.stringify({
      mcpServers: {
        wsStdio: { command: process.execPath, args: [scriptPath] },
      },
    }, null, 2);

    // 1. Direct management API call on fresh workspace
    const directSave = await saveLocalMcpConfigAndReload('workspace', payload, {
      osmatHomeDir: dataDir,
      workspaceRoot: wsDir,
    });
    expect(directSave.ok).toBe(true);
    expect(isProjectMcpApproved(wsDir, dataDir)).toBe(false);
    expect(readSpawnCount(markerPath)).toBe(0);
    if (directSave.ok) {
      expect(directSave.servers).toEqual([
        expect.objectContaining({
          name: 'wsStdio',
          scope: 'workspace',
          status: 'unapproved',
          toolCount: 0,
        }),
      ]);
    }

    // 2. HTTP route PUT /v1/mcp/local/config on a second fresh workspace
    const wsHttpDir = join(root, 'workspace-http');
    mkdirSync(wsHttpDir, { recursive: true });
    const server = createOsmatServer({
      dataDir,
      workspaceDir: wsHttpDir,
      skipAdbProbe: true,
    });
    activeServers.push(server);
    const { url: baseUrl } = await server.start(0, '127.0.0.1');

    const putRes = await fetch(`${baseUrl}/v1/mcp/local/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'workspace', content: payload }),
    });
    expect(putRes.status).toBe(200);
    const putBody = await putRes.json() as {
      ok: boolean;
      servers: Array<{ name: string; scope: string; status: string; toolCount: number }>;
    };
    expect(putBody.ok).toBe(true);
    expect(isProjectMcpApproved(wsHttpDir, dataDir)).toBe(false);
    expect(readSpawnCount(markerPath)).toBe(0);
    expect(putBody.servers).toEqual([
      expect.objectContaining({ name: 'wsStdio', scope: 'workspace', status: 'unapproved', toolCount: 0 }),
    ]);

    // 3. Explicit POST /v1/mcp/local/trust approves SHA-256 and spawns the stdio server
    const trustRes = await fetch(`${baseUrl}/v1/mcp/local/trust`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approved: true }),
    });
    expect(trustRes.status).toBe(200);
    const trustBody = await trustRes.json() as {
      ok: boolean;
      approved: boolean;
      sha256: string | null;
      servers: Array<{ name: string; scope: string; status: string; toolCount: number }>;
    };
    expect(trustBody.ok).toBe(true);
    expect(trustBody.approved).toBe(true);
    expect(trustBody.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(isProjectMcpApproved(wsHttpDir, dataDir)).toBe(true);
    expect(readSpawnCount(markerPath)).toBeGreaterThan(0);
    expect(trustBody.servers).toEqual([
      expect.objectContaining({ name: 'wsStdio', scope: 'workspace', status: 'connected', toolCount: 1 }),
    ]);
  });

  it('keeps server-side duplicate_selection 400 guardrail while allowing single-choice import across multi-editor duplicates', async () => {
    const root = makeTempDir('osmat-mcp-import-dedup-');
    const homeDir = join(root, 'home');
    const osmatHome = join(root, 'osmat-home');
    mkdirSync(join(homeDir, '.cursor'), { recursive: true });
    mkdirSync(join(homeDir, '.codeium', 'windsurf'), { recursive: true });
    mkdirSync(osmatHome, { recursive: true });

    writeFileSync(
      join(homeDir, '.cursor', 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          sharedDocs: { url: 'http://127.0.0.1:9/cursor-docs' },
        },
      }),
      'utf8',
    );
    writeFileSync(
      join(homeDir, '.codeium', 'windsurf', 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          sharedDocs: { url: 'http://127.0.0.1:9/windsurf-docs' },
        },
      }),
      'utf8',
    );

    const discovered = discoverLocalMcpConfigs({
      homeDir,
      osmatHomeDir: osmatHome,
      platform: 'linux',
    });
    const dupes = discovered.candidates.filter((c) => c.name === 'sharedDocs');
    expect(dupes).toHaveLength(2);

    // Server-side guardrail still rejects duplicate serverName selections with HTTP 400 duplicate_selection
    const rejected = await importDiscoveredLocalMcpServers(
      {
        scope: 'global',
        selections: dupes.map((c) => ({ sourceId: c.sourceId, serverName: c.name })),
      },
      { homeDir, osmatHomeDir: osmatHome, platform: 'linux', probeTimeoutMs: 50 },
    );
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.status).toBe(400);
      expect(rejected.code).toBe('duplicate_selection');
    }

    // Importing a single chosen candidate succeeds cleanly
    const accepted = await importDiscoveredLocalMcpServers(
      {
        scope: 'global',
        selections: [{ sourceId: dupes[0]!.sourceId, serverName: dupes[0]!.name }],
      },
      { homeDir, osmatHomeDir: osmatHome, platform: 'linux', probeTimeoutMs: 50 },
    );
    expect(accepted.ok).toBe(true);
    if (accepted.ok) {
      expect(accepted.imported).toEqual(['sharedDocs']);
    }
  });
});

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { validateLocalMcpJsonText } from '../src/local-mcp-management.js';
import { disposeLocalMcpPool } from '../src/mcp-client.js';

const tempDirs: string[] = [];
const runningServers: OsmatServerHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeStdioMcpScript(dir: string, filename: string, tools: Array<{ name: string; description: string }>): string {
  const scriptPath = join(dir, filename);
  writeFileSync(
    scriptPath,
    [
      "import { createInterface } from 'node:readline';",
      'const rl = createInterface({ input: process.stdin });',
      `const tools = ${JSON.stringify(tools)};`,
      "rl.on('line', (line) => {",
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      "  if (msg.method === 'initialize') {",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }) + '\\n');",
      "  } else if (msg.method === 'tools/list') {",
      "    const enriched = tools.map((t) => ({ ...t, description: `${t.description} (pid=${process.pid})` }));",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: enriched } }) + '\\n');",
      '  }',
      '});',
    ].join('\n'),
    'utf8',
  );
  return scriptPath;
}

afterEach(async () => {
  disposeLocalMcpPool();
  while (runningServers.length > 0) {
    const srv = runningServers.pop()!;
    await srv.shutdown();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('validateLocalMcpJsonText', () => {
  it('accepts empty and valid stdio + http mcpServers configs', () => {
    expect(validateLocalMcpJsonText('{\n  "mcpServers": {}\n}\n').ok).toBe(true);
    const valid = validateLocalMcpJsonText(JSON.stringify({
      mcpServers: {
        fs: { command: 'node', args: ['server.mjs'], env: { FOO: 'bar' }, timeoutMs: 8000 },
        remote: { url: 'http://127.0.0.1:9999/mcp', headers: { 'x-key': 'secret' } },
        off: { command: 'node', disabled: true },
      },
    }, null, 2));
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.serverCount).toBe(3);
      expect(valid.normalizedJson.endsWith('\n')).toBe(true);
    }
  });

  it('rejects malformed JSON syntax and invalid mcpServers schema with localized messages', () => {
    const syntax = validateLocalMcpJsonText('{ "mcpServers": { "bad": } }');
    expect(syntax.ok).toBe(false);
    if (!syntax.ok) {
      expect(syntax.code).toBe('invalid_json');
      expect(syntax.messageZh).toContain('JSON 语法错误');
    }

    const noRootObj = validateLocalMcpJsonText('[]');
    expect(noRootObj.ok).toBe(false);
    if (!noRootObj.ok) expect(noRootObj.code).toBe('invalid_root');

    const missingMap = validateLocalMcpJsonText('{}');
    expect(missingMap.ok).toBe(false);
    if (!missingMap.ok) expect(missingMap.code).toBe('invalid_mcp_servers');

    const missingTransport = validateLocalMcpJsonText(JSON.stringify({ mcpServers: { demo: { args: ['--a'] } } }));
    expect(missingTransport.ok).toBe(false);
    if (!missingTransport.ok) expect(missingTransport.code).toBe('missing_transport');

    const ambiguous = validateLocalMcpJsonText(JSON.stringify({
      mcpServers: { demo: { command: 'node', url: 'http://127.0.0.1:8080/mcp' } },
    }));
    expect(ambiguous.ok).toBe(false);
    if (!ambiguous.ok) expect(ambiguous.code).toBe('ambiguous_transport');

    const badArgs = validateLocalMcpJsonText(JSON.stringify({
      mcpServers: { demo: { command: 'node', args: [123] } },
    }));
    expect(badArgs.ok).toBe(false);
    if (!badArgs.ok) expect(badArgs.code).toBe('invalid_args');

    const badUrl = validateLocalMcpJsonText(JSON.stringify({
      mcpServers: { demo: { url: 'ftp://example.com/mcp' } },
    }));
    expect(badUrl.ok).toBe(false);
    if (!badUrl.ok) expect(badUrl.code).toBe('invalid_url');
  });
});

describe('Local MCP HTTP Management API (/v1/mcp/local/*)', () => {
  it('lists live connected/failed/disabled status across global and workspace scopes and supports per-server Reconnect', async () => {
    const dataDir = makeTempDir('osmat-mcp-home-');
    const wsDir = makeTempDir('osmat-mcp-ws-');
    const scriptsDir = makeTempDir('osmat-mcp-scripts-');

    const globalScript = writeStdioMcpScript(scriptsDir, 'global-mcp.mjs', [
      { name: 'alpha_tool', description: 'Global test tool' },
    ]);
    const wsScript = writeStdioMcpScript(scriptsDir, 'ws-mcp.mjs', [
      { name: 'beta_one', description: 'Workspace tool 1' },
      { name: 'beta_two', description: 'Workspace tool 2' },
    ]);

    // Global ~/.Osmat/mcp.json (dataDir acts as osmatHome.rootDir when passed to createOsmatServer)
    const osmatHomeRoot = dataDir;
    const prevEnvMcp = process.env.OSMAT_MCP_CONFIG;
    delete process.env.OSMAT_MCP_CONFIG;

    try {
      const globalMcpPath = join(osmatHomeRoot, 'mcp.json');
      writeFileSync(
        globalMcpPath,
        JSON.stringify({
          mcpServers: {
            'global-ok': {
              command: process.execPath,
              args: [globalScript],
              env: { SECRET_TOKEN: 'do-not-leak' },
            },
            'broken-srv': {
              command: join(scriptsDir, 'nonexistent-binary-osmat-test'),
              args: [],
            },
            'paused-srv': {
              command: process.execPath,
              args: [globalScript],
              disabled: true,
            },
          },
        }, null, 2),
        'utf8',
      );

      mkdirSync(join(wsDir, '.Osmat'), { recursive: true });
      writeFileSync(
        join(wsDir, '.Osmat', 'mcp.json'),
        JSON.stringify({
          mcpServers: {
            'ws-ok': {
              command: process.execPath,
              args: [wsScript],
            },
          },
        }, null, 2),
        'utf8',
      );

      const server = createOsmatServer({
        dataDir,
        workspaceDir: wsDir,
        skipAdbProbe: true,
      });
      runningServers.push(server);
      const { url } = await server.start(0, '127.0.0.1');

      const statusRes = await fetch(`${url}/v1/mcp/local/status`);
      expect(statusRes.status).toBe(200);
      const statusJson = await statusRes.json() as {
        ok: boolean;
        servers: Array<{
          name: string;
          scope: string;
          transport: string;
          status: string;
          toolCount: number;
          tools: Array<{ name: string; description: string }>;
          error: string | null;
        }>;
      };
      expect(statusJson.ok).toBe(true);
      expect(JSON.stringify(statusJson)).not.toContain('do-not-leak');

      const byName = new Map(statusJson.servers.map((s) => [s.name, s]));
      expect(byName.get('global-ok')?.scope).toBe('global');
      expect(byName.get('global-ok')?.status).toBe('connected');
      expect(byName.get('global-ok')?.toolCount).toBe(1);
      expect(byName.get('global-ok')?.tools[0]?.name).toBe('alpha_tool');

      expect(byName.get('ws-ok')?.scope).toBe('workspace');
      expect(byName.get('ws-ok')?.status).toBe('connected');
      expect(byName.get('ws-ok')?.toolCount).toBe(2);

      expect(byName.get('broken-srv')?.status).toBe('failed');
      expect(byName.get('broken-srv')?.toolCount).toBe(0);
      expect(byName.get('broken-srv')?.error).toBeTruthy();

      expect(byName.get('paused-srv')?.status).toBe('disabled');

      // Reconnect evicts the pooled stdio process and spawns a fresh one (new PID in tool description)
      const firstDesc = byName.get('global-ok')!.tools[0]!.description;
      const reconRes = await fetch(`${url}/v1/mcp/local/reconnect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ server: 'global-ok' }),
      });
      expect(reconRes.status).toBe(200);
      const reconJson = await reconRes.json() as {
        ok: boolean;
        server: { name: string; status: string; toolCount: number; tools: Array<{ description: string }> };
      };
      expect(reconJson.ok).toBe(true);
      expect(reconJson.server.status).toBe('connected');
      expect(reconJson.server.toolCount).toBe(1);
      expect(reconJson.server.tools[0]?.description).not.toBe(firstDesc);

      // Reconnecting unknown server returns 404
      const missingRes = await fetch(`${url}/v1/mcp/local/reconnect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ server: 'does-not-exist' }),
      });
      expect(missingRes.status).toBe(404);

      // Unregistered workspacePath is rejected with 403
      const forbiddenRes = await fetch(`${url}/v1/mcp/local/status?workspacePath=${encodeURIComponent(scriptsDir)}`);
      expect(forbiddenRes.status).toBe(403);
    } finally {
      if (prevEnvMcp === undefined) delete process.env.OSMAT_MCP_CONFIG;
      else process.env.OSMAT_MCP_CONFIG = prevEnvMcp;
    }
  });

  it('rejects invalid JSON without modifying disk and atomically saves valid JSON with immediate reload', async () => {
    const dataDir = makeTempDir('osmat-mcp-save-home-');
    const wsDir = makeTempDir('osmat-mcp-save-ws-');
    const osmatHomeRoot = dataDir;

    // Local Streamable HTTP mock MCP server
    let httpServerUrl = '';
    const httpMcp = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        if (req.method === 'DELETE') {
          res.writeHead(200);
          res.end();
          return;
        }
        const rpc = JSON.parse(body || '{}') as { id?: number; method?: string };
        res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'sess-1' });
        if (rpc.method === 'initialize') {
          res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }));
          return;
        }
        if (rpc.method === 'tools/list') {
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: { tools: [{ name: 'http_ping', description: 'Ping over Streamable HTTP' }] },
          }));
          return;
        }
        res.end('');
      });
    });
    await new Promise<void>((resolveReady) => httpMcp.listen(0, '127.0.0.1', () => resolveReady()));
    const addr = httpMcp.address();
    httpServerUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/mcp`;

    const prevEnvMcp = process.env.OSMAT_MCP_CONFIG;
    delete process.env.OSMAT_MCP_CONFIG;

    try {
      const globalPath = join(osmatHomeRoot, 'mcp.json');
      const initialContent = '{\n  "mcpServers": {}\n}\n';
      writeFileSync(globalPath, initialContent, 'utf8');

      const server = createOsmatServer({
        dataDir,
        workspaceDir: wsDir,
        skipAdbProbe: true,
      });
      runningServers.push(server);
      const { url } = await server.start(0, '127.0.0.1');

      // 1. Read existing global config
      const readRes = await fetch(`${url}/v1/mcp/local/config?scope=global`);
      expect(readRes.status).toBe(200);
      const readJson = await readRes.json() as { ok: boolean; exists: boolean; content: string; valid: boolean };
      expect(readJson.ok).toBe(true);
      expect(readJson.exists).toBe(true);
      expect(readJson.content).toBe(initialContent);

      // 2. Reject invalid JSON syntax — file on disk MUST remain untouched
      const badSyntaxRes = await fetch(`${url}/v1/mcp/local/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'global', content: '{ "mcpServers": { "broken": ' }),
      });
      expect(badSyntaxRes.status).toBe(400);
      const badSyntaxJson = await badSyntaxRes.json() as { ok: boolean; error: string; messageZh?: string };
      expect(badSyntaxJson.ok).toBe(false);
      expect(badSyntaxJson.error).toBe('invalid_json');
      expect(badSyntaxJson.messageZh).toContain('JSON 语法错误');
      expect(readFileSync(globalPath, 'utf8')).toBe(initialContent);

      // 3. Reject invalid schema — file on disk MUST remain untouched
      const badSchemaRes = await fetch(`${url}/v1/mcp/local/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'global', content: JSON.stringify({ mcpServers: { bad: {} } }) }),
      });
      expect(badSchemaRes.status).toBe(400);
      expect(readFileSync(globalPath, 'utf8')).toBe(initialContent);

      // 4. Save valid workspace config — creates .Osmat/mcp.json atomically and reloads live status immediately
      const validWorkspaceJson = JSON.stringify({
        mcpServers: {
          'http-live': { url: httpServerUrl },
        },
      }, null, 2);
      const saveRes = await fetch(`${url}/v1/mcp/local/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'workspace', content: validWorkspaceJson }),
      });
      expect(saveRes.status).toBe(200);
      const saveBody = await saveRes.json() as {
        ok: boolean;
        saved: boolean;
        scope: string;
        servers: Array<{ name: string; scope: string; status: string; toolCount: number }>;
      };
      expect(saveBody.ok).toBe(true);
      expect(saveBody.saved).toBe(true);
      expect(saveBody.scope).toBe('workspace');
      expect(saveBody.servers).toHaveLength(1);
      expect(saveBody.servers[0]?.name).toBe('http-live');
      expect(saveBody.servers[0]?.scope).toBe('workspace');
      expect(saveBody.servers[0]?.status).toBe('connected');
      expect(saveBody.servers[0]?.toolCount).toBe(1);

      const wsDisk = readFileSync(join(wsDir, '.Osmat', 'mcp.json'), 'utf8');
      expect(wsDisk).toContain(httpServerUrl);
      expect(wsDisk.includes('\r')).toBe(false);
    } finally {
      await new Promise<void>((resolveClosed) => httpMcp.close(() => resolveClosed()));
      if (prevEnvMcp === undefined) delete process.env.OSMAT_MCP_CONFIG;
      else process.env.OSMAT_MCP_CONFIG = prevEnvMcp;
    }
  });
});

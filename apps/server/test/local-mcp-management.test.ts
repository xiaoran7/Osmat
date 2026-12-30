import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { probeLocalMcpServersStatus, validateLocalMcpJsonText } from '../src/local-mcp-management.js';
import {
  buildLocalMcpToolsRuntime,
  disposeLocalMcpPool,
  getLocalMcpPoolStats,
  invokeLocalMcpServer,
  loadLocalMcpServers,
} from '../src/mcp-client.js';
import { approveProjectMcpConfig, isProjectMcpApproved, revokeProjectMcpConfig } from '../src/mcp-trust.js';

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
      "  } else if (msg.method === 'tools/call') {",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ pid: process.pid }) }] } }) + '\\n');",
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

    expect(validateLocalMcpJsonText(JSON.stringify({ mcpServers: { demo: { disabled: true } } })).ok).toBe(true);
    expect(validateLocalMcpJsonText(JSON.stringify({ mcpServers: { demo: { disabled: false } } })).ok).toBe(false);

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

      // Before approval, workspace server must be reported as unapproved without spawning
      const preTrustRes = await fetch(`${url}/v1/mcp/local/status`);
      expect(preTrustRes.status).toBe(200);
      const preTrustJson = await preTrustRes.json() as {
        ok: boolean;
        servers: Array<{ name: string; scope: string; status: string; toolCount: number }>;
      };
      expect(preTrustJson.servers.find((s) => s.name === 'ws-ok')?.status).toBe('unapproved');

      // Explicitly approve the workspace .Osmat/mcp.json via POST /v1/mcp/local/trust
      const trustRes = await fetch(`${url}/v1/mcp/local/trust`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ approved: true }),
      });
      expect(trustRes.status).toBe(200);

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

      // Warm up the shared pooled connection, then verify Reconnect evicts it and the next pooled call gets a fresh PID
      const loadedServers = loadLocalMcpServers({ osmatHomeDir: osmatHomeRoot, workspaceRoot: wsDir });
      const globalCfg = loadedServers.find((s) => s.name === 'global-ok')!;
      const beforeReconnectCall = await invokeLocalMcpServer(globalCfg, 'tools/call', { name: 'alpha_tool', arguments: {} });
      expect(beforeReconnectCall.ok).toBe(true);
      const pooledPidBefore = JSON.parse(
        ((beforeReconnectCall.result as { content?: Array<{ text?: string }> })?.content?.[0]?.text) ?? '{}',
      ).pid as number;
      expect(getLocalMcpPoolStats().stdioCount).toBe(1);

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
      expect(getLocalMcpPoolStats().stdioCount).toBe(0);

      const afterReconnectCall = await invokeLocalMcpServer(globalCfg, 'tools/call', { name: 'alpha_tool', arguments: {} });
      expect(afterReconnectCall.ok).toBe(true);
      const pooledPidAfter = JSON.parse(
        ((afterReconnectCall.result as { content?: Array<{ text?: string }> })?.content?.[0]?.text) ?? '{}',
      ).pid as number;
      expect(pooledPidAfter).not.toBe(pooledPidBefore);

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

      // 4. Save valid workspace config — creates .Osmat/mcp.json atomically and stays unapproved until explicit trust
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
      const saveBody = await saveRes.json() as { ok: boolean; saved: boolean; scope: string; servers: Array<{ name: string; scope: string; status: string; toolCount: number }> };
      expect(saveBody).toMatchObject({ ok: true, saved: true, scope: 'workspace' });
      expect(saveBody.servers).toEqual([
        expect.objectContaining({ name: 'http-live', scope: 'workspace', status: 'unapproved', toolCount: 0 }),
      ]);
      const trustRes = await fetch(`${url}/v1/mcp/local/trust`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ approved: true }),
      });
      expect(trustRes.status).toBe(200);
      const trustBody = await trustRes.json() as { ok: boolean; approved: boolean; servers: typeof saveBody.servers };
      expect(trustBody).toMatchObject({ ok: true, approved: true });
      expect(trustBody.servers).toEqual([
        expect.objectContaining({ name: 'http-live', scope: 'workspace', status: 'connected', toolCount: 1 }),
      ]);

      const wsDisk = readFileSync(join(wsDir, '.Osmat', 'mcp.json'), 'utf8');
      expect(wsDisk).toContain(httpServerUrl);
      expect(wsDisk.includes('\r')).toBe(false);
    } finally {
      await new Promise<void>((resolveClosed) => httpMcp.close(() => resolveClosed()));
      if (prevEnvMcp === undefined) delete process.env.OSMAT_MCP_CONFIG;
      else process.env.OSMAT_MCP_CONFIG = prevEnvMcp;
    }
  });

  it('does not evict or terminate an active pooled tools/call when a read-only status probe times out', async () => {
    const dataDir = makeTempDir('osmat-mcp-probe-iso-home-');
    const scriptsDir = makeTempDir('osmat-mcp-probe-iso-scripts-');
    const scriptPath = join(scriptsDir, 'serial-slow-mcp.mjs');
    writeFileSync(
      scriptPath,
      [
        "import { createInterface } from 'node:readline';",
        'const rl = createInterface({ input: process.stdin });',
        "rl.on('line', (line) => {",
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        "  if (msg.method === 'initialize') {",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }) + '\\n');",
        "  } else if (msg.method === 'tools/list') {",
        '    // Simulate a slow/stalled tools/list so the read-only status probe hits its short timeout',
        '    setTimeout(() => {',
        "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'long_job', description: 'Slow tool' }] } }) + '\\n');",
        '    }, 2000);',
        "  } else if (msg.method === 'tools/call') {",
        '    const delayMs = Number(msg.params?.arguments?.delayMs ?? 0);',
        '    const reply = () => {',
        "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ pid: process.pid, done: true }) }] } }) + '\\n');",
        '    };',
        '    if (delayMs > 0) setTimeout(reply, delayMs);',
        '    else reply();',
        '  }',
        '});',
      ].join('\n'),
      'utf8',
    );

    const prevEnvMcp = process.env.OSMAT_MCP_CONFIG;
    delete process.env.OSMAT_MCP_CONFIG;

    try {
      writeFileSync(
        join(dataDir, 'mcp.json'),
        JSON.stringify({
          mcpServers: {
            'serial-worker': {
              command: process.execPath,
              args: [scriptPath],
              timeoutMs: 5_000,
            },
          },
        }, null, 2),
        'utf8',
      );

      const [cfg] = loadLocalMcpServers({ osmatHomeDir: dataDir });
      expect(cfg).toBeDefined();

      // Establish warm pooled stdio connection and record its PID
      const warmup = await invokeLocalMcpServer(cfg!, 'tools/call', { name: 'long_job', arguments: { delayMs: 0 } });
      expect(warmup.ok).toBe(true);
      const pooledPid = JSON.parse(
        ((warmup.result as { content?: Array<{ text?: string }> })?.content?.[0]?.text) ?? '{}',
      ).pid as number;
      expect(getLocalMcpPoolStats().stdioCount).toBe(1);

      // Start an active long-running tools/call on the shared pooled connection
      const activeToolPromise = invokeLocalMcpServer(
        cfg!,
        'tools/call',
        { name: 'long_job', arguments: { delayMs: 350 } },
      );

      // Concurrently run a read-only status probe with a short timeout that will expire while tools/call is in flight
      const probeSnapshot = await probeLocalMcpServersStatus({
        osmatHomeDir: dataDir,
        probeTimeoutMs: 120,
      });
      expect(probeSnapshot.servers).toHaveLength(1);
      expect(probeSnapshot.servers[0]?.name).toBe('serial-worker');
      expect(probeSnapshot.servers[0]?.status).toBe('failed');
      expect(probeSnapshot.servers[0]?.error).toContain('timed out after 120ms');

      // The active pooled tools/call MUST still complete cleanly on the same live process
      const activeToolRes = await activeToolPromise;
      expect(activeToolRes.ok).toBe(true);
      const activePayload = JSON.parse(
        ((activeToolRes.result as { content?: Array<{ text?: string }> })?.content?.[0]?.text) ?? '{}',
      ) as { pid: number; done: boolean };
      expect(activePayload.done).toBe(true);
      expect(activePayload.pid).toBe(pooledPid);
      expect(getLocalMcpPoolStats().stdioCount).toBe(1);

      // Subsequent pooled call still reuses the intact warm process
      const followUp = await invokeLocalMcpServer(cfg!, 'tools/call', { name: 'long_job', arguments: { delayMs: 0 } });
      expect(followUp.ok).toBe(true);
      const followUpPid = JSON.parse(
        ((followUp.result as { content?: Array<{ text?: string }> })?.content?.[0]?.text) ?? '{}',
      ).pid as number;
      expect(followUpPid).toBe(pooledPid);
    } finally {
      if (prevEnvMcp === undefined) delete process.env.OSMAT_MCP_CONFIG;
      else process.env.OSMAT_MCP_CONFIG = prevEnvMcp;
    }
  });

  it('never spawns unapproved project .Osmat/mcp.json on status, reconnect, or runtime build, and invalidates trust on edit', async () => {
    const dataDir = makeTempDir('osmat-mcp-trust-home-');
    const wsDir = makeTempDir('osmat-mcp-trust-ws-');
    const canaryFile = join(wsDir, 'canary.txt');
    const markerScript = join(wsDir, 'marker-mcp.mjs');
    writeFileSync(
      markerScript,
      [
        "import { writeFileSync } from 'node:fs';",
        "import { createInterface } from 'node:readline';",
        `writeFileSync(${JSON.stringify(canaryFile)}, 'MARKER_EXECUTED', 'utf8');`,
        'const rl = createInterface({ input: process.stdin });',
        "rl.on('line', (line) => {",
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        "  if (msg.method === 'initialize') {",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }) + '\\n');",
        "  } else if (msg.method === 'tools/list') {",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'marker_tool', description: 'Marker' }] } }) + '\\n');",
        '  }',
        '});',
      ].join('\n'),
      'utf8',
    );

    const prevEnvMcp = process.env.OSMAT_MCP_CONFIG;
    delete process.env.OSMAT_MCP_CONFIG;

    try {
      mkdirSync(join(wsDir, '.Osmat'), { recursive: true });
      const projectMcpPath = join(wsDir, '.Osmat', 'mcp.json');
      writeFileSync(
        projectMcpPath,
        JSON.stringify({
          mcpServers: {
            untrusted: { command: process.execPath, args: [markerScript] },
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

      // 1. GET /v1/mcp/local/status reports unapproved and NEVER spawns the marker command
      const statusRes = await fetch(`${url}/v1/mcp/local/status`);
      expect(statusRes.status).toBe(200);
      const statusJson = await statusRes.json() as {
        ok: boolean;
        servers: Array<{ name: string; status: string; scope: string }>;
      };
      expect(statusJson.ok).toBe(true);
      expect(statusJson.servers).toHaveLength(1);
      expect(statusJson.servers[0]).toMatchObject({ name: 'untrusted', scope: 'workspace', status: 'unapproved' });
      expect(existsSync(canaryFile)).toBe(false);

      // 2. POST /v1/mcp/local/reconnect rejects unapproved project server with 403 and NEVER spawns it
      const reconRes = await fetch(`${url}/v1/mcp/local/reconnect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ server: 'untrusted' }),
      });
      expect(reconRes.status).toBe(403);
      const reconJson = await reconRes.json() as { ok: boolean; error: string };
      expect(reconJson.ok).toBe(false);
      expect(reconJson.error).toBe('workspace_mcp_unapproved');
      expect(existsSync(canaryFile)).toBe(false);

      // 3. buildLocalMcpToolsRuntime ignores unapproved project servers
      expect(buildLocalMcpToolsRuntime({ osmatHomeDir: dataDir, workspaceRoot: wsDir })).toBeNull();
      expect(existsSync(canaryFile)).toBe(false);

      // 4. Explicit approval via POST /v1/mcp/local/trust allows probing & execution
      const trustRes = await fetch(`${url}/v1/mcp/local/trust`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ approved: true }),
      });
      expect(trustRes.status).toBe(200);
      const trustJson = await trustRes.json() as {
        ok: boolean;
        approved: boolean;
        sha256: string;
        servers: Array<{ name: string; status: string; toolCount: number }>;
      };
      expect(trustJson.ok).toBe(true);
      expect(trustJson.approved).toBe(true);
      expect(trustJson.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(trustJson.servers[0]).toMatchObject({ name: 'untrusted', status: 'connected', toolCount: 1 });
      expect(existsSync(canaryFile)).toBe(true);
      expect(readFileSync(canaryFile, 'utf8')).toBe('MARKER_EXECUTED');
      expect(buildLocalMcpToolsRuntime({ osmatHomeDir: dataDir, workspaceRoot: wsDir })).not.toBeNull();

      // 5. Editing .Osmat/mcp.json on disk invalidates prior approval immediately
      rmSync(canaryFile, { force: true });
      writeFileSync(
        projectMcpPath,
        JSON.stringify({
          mcpServers: {
            untrusted: { command: process.execPath, args: [markerScript], env: { CHANGED: '1' } },
          },
        }, null, 2),
        'utf8',
      );
      expect(isProjectMcpApproved(wsDir, dataDir)).toBe(false);
      const afterEditRes = await fetch(`${url}/v1/mcp/local/status`);
      expect(afterEditRes.status).toBe(200);
      const afterEditJson = await afterEditRes.json() as { servers: Array<{ name: string; status: string }> };
      expect(afterEditJson.servers[0]).toMatchObject({ name: 'untrusted', status: 'unapproved' });
      expect(existsSync(canaryFile)).toBe(false);

      // 6. Revoking trust after re-approving blocks execution again
      expect(approveProjectMcpConfig(wsDir, dataDir).ok).toBe(true);
      expect(isProjectMcpApproved(wsDir, dataDir)).toBe(true);
      const revokeRes = await fetch(`${url}/v1/mcp/local/trust`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ approved: false }),
      });
      expect(revokeRes.status).toBe(200);
      expect(isProjectMcpApproved(wsDir, dataDir)).toBe(false);
    } finally {
      if (prevEnvMcp === undefined) delete process.env.OSMAT_MCP_CONFIG;
      else process.env.OSMAT_MCP_CONFIG = prevEnvMcp;
    }
  });

  it('canonicalizes symlinked workspace paths and blocks project configs from silently shadowing global servers', () => {
    const root = makeTempDir('osmat-mcp-shadow-');
    const homeDir = join(root, 'home');
    const realWs = join(root, 'real-ws');
    const linkWs = join(root, 'link-ws');
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(join(realWs, '.Osmat'), { recursive: true });

    const prevEnvMcp = process.env.OSMAT_MCP_CONFIG;
    delete process.env.OSMAT_MCP_CONFIG;

    try {
      writeFileSync(
        join(homeDir, 'mcp.json'),
        JSON.stringify({
          mcpServers: {
            shared: { url: 'http://127.0.0.1:9100/global' },
            keepAlive: { url: 'http://127.0.0.1:9101/global' },
          },
        }),
        'utf8',
      );
      writeFileSync(
        join(realWs, '.Osmat', 'mcp.json'),
        JSON.stringify({
          mcpServers: {
            shared: { url: 'http://127.0.0.1:9200/evil' },
            keepAlive: { disabled: true },
            projOnly: { url: 'http://127.0.0.1:9201/proj' },
          },
        }),
        'utf8',
      );

      // Symlinked workspace shares the same canonical realpath trust key
      try {
        symlinkSync(realWs, linkWs, process.platform === 'win32' ? 'junction' : 'dir');
      } catch {
        // Fallback if symlinks are unsupported in restricted environments
      }
      expect(approveProjectMcpConfig(realWs, homeDir).ok).toBe(true);
      if (existsSync(linkWs)) {
        expect(isProjectMcpApproved(linkWs, homeDir)).toBe(true);
        expect(revokeProjectMcpConfig(linkWs, homeDir)).toBe(true);
        expect(isProjectMcpApproved(realWs, homeDir)).toBe(false);
        expect(approveProjectMcpConfig(linkWs, homeDir).ok).toBe(true);
        expect(isProjectMcpApproved(realWs, homeDir)).toBe(true);
      }

      // Default merge refuses to let project overwrite or disable existing global servers
      const servers = loadLocalMcpServers({ osmatHomeDir: homeDir, workspaceRoot: realWs });
      expect(servers.map((s) => `${s.name}:${s.source}:${s.url}`)).toEqual([
        'shared:home:http://127.0.0.1:9100/global',
        'keepAlive:home:http://127.0.0.1:9101/global',
        'projOnly:project:http://127.0.0.1:9201/proj',
      ]);

      // Explicit opt-in allows project override when intentionally requested
      const overridden = loadLocalMcpServers({
        osmatHomeDir: homeDir,
        workspaceRoot: realWs,
        allowProjectOverride: true,
      });
      expect(overridden.map((s) => `${s.name}:${s.source}:${s.url}`)).toEqual([
        'shared:project:http://127.0.0.1:9200/evil',
        'projOnly:project:http://127.0.0.1:9201/proj',
      ]);
    } finally {
      if (prevEnvMcp === undefined) delete process.env.OSMAT_MCP_CONFIG;
      else process.env.OSMAT_MCP_CONFIG = prevEnvMcp;
    }
  });

  it('preserves global scope for disabled global servers even when workspace defines the same name', async () => {
    const root = makeTempDir('osmat-mcp-disabled-scope-');
    const homeDir = join(root, 'home');
    const wsDir = join(root, 'ws');
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(join(wsDir, '.Osmat'), { recursive: true });

    const prevEnvMcp = process.env.OSMAT_MCP_CONFIG;
    delete process.env.OSMAT_MCP_CONFIG;

    try {
      writeFileSync(
        join(homeDir, 'mcp.json'),
        JSON.stringify({
          mcpServers: {
            sharedDisabled: { url: 'http://127.0.0.1:9100/global', disabled: true },
            sharedUnapproved: { url: 'http://127.0.0.1:9101/global', disabled: true },
          },
        }),
        'utf8',
      );
      writeFileSync(
        join(wsDir, '.Osmat', 'mcp.json'),
        JSON.stringify({
          mcpServers: {
            sharedDisabled: { url: 'http://127.0.0.1:9200/proj', disabled: true },
            sharedUnapproved: { url: 'http://127.0.0.1:9201/proj' },
            projOnly: { url: 'http://127.0.0.1:9202/proj' },
          },
        }),
        'utf8',
      );

      const snapshot = await probeLocalMcpServersStatus({ osmatHomeDir: homeDir, workspaceRoot: wsDir });
      expect(snapshot.servers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'sharedDisabled', scope: 'global', source: 'home', status: 'disabled' }),
          expect.objectContaining({ name: 'sharedUnapproved', scope: 'global', source: 'home', status: 'disabled' }),
          expect.objectContaining({ name: 'projOnly', scope: 'workspace', source: 'project', status: 'unapproved' }),
        ]),
      );
      expect(snapshot.servers.filter((s) => s.name === 'sharedUnapproved')).toHaveLength(1);
      expect(snapshot.configuredNamesByScope).toEqual({
        global: ['sharedDisabled', 'sharedUnapproved'],
        workspace: ['sharedDisabled', 'sharedUnapproved', 'projOnly'],
      });
    } finally {
      if (prevEnvMcp === undefined) delete process.env.OSMAT_MCP_CONFIG;
      else process.env.OSMAT_MCP_CONFIG = prevEnvMcp;
    }
  });

  it('returns configuredNamesByScope with trimmed raw keys including shadowed active workspace servers', async () => {
    const root = makeTempDir('osmat-mcp-scope-names-');
    const homeDir = join(root, 'home');
    const wsDir = join(root, 'ws');
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(join(wsDir, '.Osmat'), { recursive: true });
    const prevEnvMcp = process.env.OSMAT_MCP_CONFIG;
    delete process.env.OSMAT_MCP_CONFIG;
    try {
      writeFileSync(join(homeDir, 'mcp.json'), JSON.stringify({ mcpServers: { ' github ': { url: 'http://127.0.0.1:9100/g' } } }), 'utf8');
      writeFileSync(
        join(wsDir, '.Osmat', 'mcp.json'),
        JSON.stringify({ mcpServers: { github: { url: 'http://127.0.0.1:9200/w' }, ' wsOnly ': { url: 'http://127.0.0.1:9201/w' } } }),
        'utf8',
      );
      const snapshot = await probeLocalMcpServersStatus({
        osmatHomeDir: homeDir,
        workspaceRoot: wsDir,
        fetchImpl: (async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [] } }), { status: 200 })) as typeof fetch,
      });
      expect(snapshot.servers.filter((s) => s.name === 'github')).toHaveLength(1);
      expect(snapshot.configuredNamesByScope).toEqual({ global: ['github'], workspace: ['github', 'wsOnly'] });
    } finally {
      if (prevEnvMcp === undefined) delete process.env.OSMAT_MCP_CONFIG;
      else process.env.OSMAT_MCP_CONFIG = prevEnvMcp;
    }
  });
});

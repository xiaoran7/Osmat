import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  disposeLocalMcpPool,
  getLocalMcpPoolStats,
  invokeLocalMcpServer,
  loadLocalMcpServers,
} from '../src/mcp-client.js';
import { buildMcpServerSignature } from '../src/mcp-pool.js';
import { approveProjectMcpConfig } from '../src/mcp-trust.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function writeTestStdioServer(dir: string): string {
  const scriptPath = join(dir, 'mcp-stdio-probe.mjs');
  writeFileSync(
    scriptPath,
    `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }) + '\\n');
    return;
  }
  if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ pid: process.pid }) }] } }) + '\\n');
  }
});
`,
    'utf8',
  );
  return scriptPath;
}

async function startStrictHttpMcpServer(): Promise<{
  url: string;
  deletedSessions: string[];
  observedHeaders: Array<{ method: string; contentType?: string; accept?: string; sessionId?: string }>;
  close: () => Promise<void>;
}> {
  const deletedSessions: string[] = [];
  const observedHeaders: Array<{ method: string; contentType?: string; accept?: string; sessionId?: string }> = [];
  let sessionSeq = 0;

  const hasDuplicateHeader = (rawHeaders: string[], targetLower: string): boolean => {
    let count = 0;
    for (let i = 0; i < rawHeaders.length; i += 2) {
      if (rawHeaders[i]?.toLowerCase() === targetLower) count += 1;
    }
    return count > 1;
  };

  const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
    const ct = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined;
    const accept = typeof req.headers.accept === 'string' ? req.headers.accept : undefined;
    const sid = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'] : undefined;
    observedHeaders.push({ method: req.method ?? 'GET', contentType: ct, accept, sessionId: sid });

    if (
      (ct && ct.includes(',')) ||
      hasDuplicateHeader(req.rawHeaders, 'content-type') ||
      (sid && sid.includes(',')) ||
      hasDuplicateHeader(req.rawHeaders, 'mcp-session-id')
    ) {
      res.writeHead(415, { 'content-type': 'text/plain' });
      res.end(`Unsupported Media Type or duplicate header: ct=${ct ?? ''} sid=${sid ?? ''}`);
      return;
    }

    if (req.method === 'DELETE') {
      if (sid) deletedSessions.push(sid);
      res.writeHead(204);
      res.end();
      return;
    }

    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { id?: number; method?: string };
      if (body.method === 'initialize') {
        const nextSid = `strict-sid-${++sessionSeq}`;
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': nextSid });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }));
        return;
      }
      if (body.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (body.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'ping', description: 'Ping' }] } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: sid ?? 'ok' }] } }));
    });
  });

  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const addr = srv.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    deletedSessions,
    observedHeaders,
    close: () => new Promise<void>((r) => srv.close(() => r())),
  };
}

afterEach(() => {
  disposeLocalMcpPool();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('MCP pool base-layer pruning and case-insensitive HTTP header merging', () => {
  it('immediately evicts global HTTP session (with DELETE) and stdio child process when disabled in shared home/mcp.json and reloaded in Project B', async () => {
    const root = makeTempDir('osmat-mcp-global-prune-');
    const home = join(root, 'home');
    const projA = join(root, 'proj-a');
    const projB = join(root, 'proj-b');
    mkdirSync(home, { recursive: true });
    mkdirSync(join(projA, '.Osmat'), { recursive: true });
    mkdirSync(join(projB, '.Osmat'), { recursive: true });
    const script = writeTestStdioServer(root);
    const srv = await startStrictHttpMcpServer();

    try {
      writeFileSync(
        join(home, 'mcp.json'),
        JSON.stringify({
          mcpServers: {
            globalHttp: { url: srv.url, headers: { Authorization: 'Bearer token-v1' } },
            globalStdio: { command: process.execPath, args: [script] },
          },
        }),
        'utf8',
      );
      writeFileSync(join(projA, '.Osmat', 'mcp.json'), JSON.stringify({ mcpServers: {} }), 'utf8');
      writeFileSync(join(projB, '.Osmat', 'mcp.json'), JSON.stringify({ mcpServers: {} }), 'utf8');

      // Both Project A and Project B load the shared global config; Project A opens both pooled connections.
      const listA = loadLocalMcpServers({ osmatHomeDir: home, workspaceRoot: projA });
      loadLocalMcpServers({ osmatHomeDir: home, workspaceRoot: projB });

      const httpRes = await invokeLocalMcpServer(listA.find((s) => s.name === 'globalHttp')!, 'tools/call', { name: 'ping', arguments: {} });
      const stdioRes = await invokeLocalMcpServer(listA.find((s) => s.name === 'globalStdio')!, 'tools/call', { name: 'probe', arguments: {} });
      expect(httpRes.ok && stdioRes.ok).toBe(true);
      const stdioPid = (JSON.parse((stdioRes.result as { content: Array<{ text: string }> }).content[0]!.text) as { pid: number }).pid;
      expect(getLocalMcpPoolStats()).toEqual({ stdioCount: 1, httpCount: 1 });

      // Disable both global servers in shared home/mcp.json and reload ONLY in Project B.
      writeFileSync(
        join(home, 'mcp.json'),
        JSON.stringify({
          mcpServers: {
            globalHttp: { url: srv.url, headers: { Authorization: 'Bearer token-v1' }, disabled: true },
            globalStdio: { command: process.execPath, args: [script], disabled: true },
          },
        }),
        'utf8',
      );
      expect(loadLocalMcpServers({ osmatHomeDir: home, workspaceRoot: projB })).toEqual([]);
      expect(getLocalMcpPoolStats()).toEqual({ stdioCount: 0, httpCount: 0 });
      await expect.poll(() => srv.deletedSessions, { timeout: 2000 }).toEqual(['strict-sid-1']);
      await expect.poll(() => isPidAlive(stdioPid), { timeout: 2000 }).toBe(false);
    } finally {
      await srv.close();
    }
  });

  it('keeps Project A project-scoped override alive when the global entry is disabled in shared home/mcp.json', async () => {
    const root = makeTempDir('osmat-mcp-project-override-');
    const home = join(root, 'home');
    const projA = join(root, 'proj-a');
    const projB = join(root, 'proj-b');
    mkdirSync(home, { recursive: true });
    mkdirSync(join(projA, '.Osmat'), { recursive: true });
    mkdirSync(join(projB, '.Osmat'), { recursive: true });
    const srv = await startStrictHttpMcpServer();

    try {
      writeFileSync(
        join(home, 'mcp.json'),
        JSON.stringify({ mcpServers: { sharedSrv: { url: srv.url } } }),
        'utf8',
      );
      // Project A defines a project-scoped override with the exact same URL/signature.
      writeFileSync(
        join(projA, '.Osmat', 'mcp.json'),
        JSON.stringify({ mcpServers: { sharedSrv: { url: srv.url } } }),
        'utf8',
      );
      writeFileSync(join(projB, '.Osmat', 'mcp.json'), JSON.stringify({ mcpServers: {} }), 'utf8');

      approveProjectMcpConfig(projA, home);
      const listA = loadLocalMcpServers({ osmatHomeDir: home, workspaceRoot: projA, allowProjectOverride: true });
      const listB = loadLocalMcpServers({ osmatHomeDir: home, workspaceRoot: projB });
      expect(listA[0]?.source).toBe('project');
      expect(listB[0]?.source).toBe('home');

      const resA = await invokeLocalMcpServer(listA[0]!, 'tools/call', { name: 'ping', arguments: {} });
      expect(resA.ok).toBe(true);
      expect(getLocalMcpPoolStats()).toEqual({ stdioCount: 0, httpCount: 1 });

      // Disable global entry in shared home/mcp.json and reload in Project B -> Project A's project-layer session stays alive.
      writeFileSync(
        join(home, 'mcp.json'),
        JSON.stringify({ mcpServers: { sharedSrv: { url: srv.url, disabled: true } } }),
        'utf8',
      );
      expect(loadLocalMcpServers({ osmatHomeDir: home, workspaceRoot: projB })).toEqual([]);
      expect(getLocalMcpPoolStats()).toEqual({ stdioCount: 0, httpCount: 1 });
      expect(srv.deletedSessions).toEqual([]);
    } finally {
      await srv.close();
    }
  });

  it('merges title-cased Content-Type, Accept, and Mcp-Session-Id headers without duplication and shares pool signature across header casing', async () => {
    const srv = await startStrictHttpMcpServer();
    try {
      const cfgTitle = {
        name: 'strictHttp',
        transport: 'http' as const,
        url: srv.url,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'Mcp-Session-Id': 'stale-user-session',
        },
      };
      const cfgLower = {
        name: 'strictHttp',
        transport: 'http' as const,
        url: srv.url,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'mcp-session-id': 'stale-user-session',
        },
      };
      expect(buildMcpServerSignature(cfgTitle)).toBe(buildMcpServerSignature(cfgLower));

      const res = await invokeLocalMcpServer(cfgTitle, 'tools/list', {}, { pooled: false });
      expect(res.ok).toBe(true);
      const postHeaders = srv.observedHeaders.filter((h) => h.method === 'POST');
      expect(postHeaders.length).toBe(3);
      for (const h of postHeaders) {
        expect(h.contentType).toBe('application/json');
        expect(h.accept).toBe('application/json');
      }
      expect(postHeaders[1]?.sessionId).toBe('strict-sid-1');
      expect(postHeaders[2]?.sessionId).toBe('strict-sid-1');
      expect(srv.deletedSessions).toEqual(['strict-sid-1']);
    } finally {
      await srv.close();
    }
  });

  it('preserves sibling global session on local project disable, and evicts immediately on shared global credential rotation', async () => {
    const root = makeTempDir('osmat-mcp-rotate-');
    const home = join(root, 'home');
    const projA = join(root, 'proj-a');
    const projB = join(root, 'proj-b');
    mkdirSync(home, { recursive: true });
    mkdirSync(join(projA, '.Osmat'), { recursive: true });
    mkdirSync(join(projB, '.Osmat'), { recursive: true });
    const srv = await startStrictHttpMcpServer();

    try {
      writeFileSync(
        join(home, 'mcp.json'),
        JSON.stringify({ mcpServers: { globalHttp: { url: srv.url, headers: { Authorization: 'Bearer v1' } } } }),
        'utf8',
      );
      const listA = loadLocalMcpServers({ osmatHomeDir: home, workspaceRoot: projA });
      loadLocalMcpServers({ osmatHomeDir: home, workspaceRoot: projB });
      expect((await invokeLocalMcpServer(listA[0]!, 'tools/call', { name: 'ping', arguments: {} })).ok).toBe(true);
      expect(getLocalMcpPoolStats()).toEqual({ stdioCount: 0, httpCount: 1 });

      // Local disable in projB/.Osmat/mcp.json must NOT prune Project A's global session.
      writeFileSync(join(projB, '.Osmat', 'mcp.json'), JSON.stringify({ mcpServers: { globalHttp: { disabled: true } } }), 'utf8');
      approveProjectMcpConfig(projB, home);
      expect(loadLocalMcpServers({ osmatHomeDir: home, workspaceRoot: projB, allowProjectOverride: true })).toEqual([]);
      expect(getLocalMcpPoolStats()).toEqual({ stdioCount: 0, httpCount: 1 });
      expect(srv.deletedSessions).toEqual([]);

      // Rotate auth token in shared home/mcp.json and reload in Project B -> old v1 session evicts immediately with DELETE.
      writeFileSync(
        join(home, 'mcp.json'),
        JSON.stringify({ mcpServers: { globalHttp: { url: srv.url, headers: { Authorization: 'Bearer v2' } } } }),
        'utf8',
      );
      loadLocalMcpServers({ osmatHomeDir: home, workspaceRoot: projB });
      expect(getLocalMcpPoolStats()).toEqual({ stdioCount: 0, httpCount: 0 });
      await expect.poll(() => srv.deletedSessions, { timeout: 2000 }).toEqual(['strict-sid-1']);
    } finally {
      await srv.close();
    }
  });

  it('does not re-initialize or re-pool an evicted HTTP signature when an in-flight warm call returns 404 after sibling scope eviction', async () => {
    const root = makeTempDir('osmat-mcp-inflight-evict-');
    const home = join(root, 'home');
    const projA = join(root, 'proj-a');
    const projB = join(root, 'proj-b');
    mkdirSync(home, { recursive: true });
    mkdirSync(join(projA, '.Osmat'), { recursive: true });
    mkdirSync(join(projB, '.Osmat'), { recursive: true });

    let initCalls = 0;
    let toolCalls = 0;
    const deletedSessions: string[] = [];
    let notifyWarmCallStarted!: () => void;
    const warmCallStarted = new Promise<void>((r) => { notifyWarmCallStarted = r; });
    let releaseWarmCall!: () => void;
    const warmCallGate = new Promise<void>((r) => { releaseWarmCall = r; });

    const mockFetch: typeof fetch = async (_url, init) => {
      const headers = new Headers(init?.headers);
      if (init?.method === 'DELETE') {
        deletedSessions.push(headers.get('mcp-session-id') ?? '');
        return new Response(null, { status: 204 });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string };
      if (body.method === 'initialize') {
        initCalls += 1;
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }),
          { status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': `mock-sid-${initCalls}` } },
        );
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      toolCalls += 1;
      if (toolCalls === 1) {
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'warm-ok' }] } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      // Second call suspends in-flight on the warm session until sibling scope evicts & deletes it.
      notifyWarmCallStarted();
      await warmCallGate;
      return new Response('session expired after delete', { status: 404 });
    };

    const mcpUrl = 'https://mcp.interleave.test/rpc';
    writeFileSync(
      join(home, 'mcp.json'),
      JSON.stringify({ mcpServers: { globalHttp: { url: mcpUrl, headers: { Authorization: 'Bearer token-v1' } } } }),
      'utf8',
    );
    writeFileSync(join(projA, '.Osmat', 'mcp.json'), JSON.stringify({ mcpServers: {} }), 'utf8');
    writeFileSync(join(projB, '.Osmat', 'mcp.json'), JSON.stringify({ mcpServers: {} }), 'utf8');

    const listA = loadLocalMcpServers({ osmatHomeDir: home, workspaceRoot: projA });
    loadLocalMcpServers({ osmatHomeDir: home, workspaceRoot: projB });
    const oldCfg = listA[0]!;

    // 1. Warm up the pooled HTTP session with oldCfg (token-v1).
    const first = await invokeLocalMcpServer(oldCfg, 'tools/call', { name: 'ping', arguments: {} }, { fetchImpl: mockFetch });
    expect(first.ok).toBe(true);
    expect(initCalls).toBe(1);
    expect(getLocalMcpPoolStats(mockFetch)).toEqual({ stdioCount: 0, httpCount: 1 });

    // 2. Start an in-flight warm call that suspends before receiving a response.
    const inFlightCall = invokeLocalMcpServer(oldCfg, 'tools/call', { name: 'ping', arguments: {} }, { fetchImpl: mockFetch });
    await warmCallStarted;

    // 3. While suspended, disable/rotate the global config and reload in sibling Project B.
    writeFileSync(
      join(home, 'mcp.json'),
      JSON.stringify({ mcpServers: { globalHttp: { url: mcpUrl, headers: { Authorization: 'Bearer token-v2' } } } }),
      'utf8',
    );
    loadLocalMcpServers({ osmatHomeDir: home, workspaceRoot: projB });
    expect(getLocalMcpPoolStats(mockFetch)).toEqual({ stdioCount: 0, httpCount: 0 });
    await expect.poll(() => deletedSessions, { timeout: 2000 }).toEqual(['mock-sid-1']);

    // 4. Release the suspended warm call with HTTP 404 -> must NOT re-initialize or re-pool oldCfg.
    releaseWarmCall();
    const res = await inFlightCall;
    expect(res.ok).toBe(false);
    expect(res.error).toContain('HTTP 404');
    expect(initCalls).toBe(1);
    expect(toolCalls).toBe(2);
    expect(getLocalMcpPoolStats(mockFetch)).toEqual({ stdioCount: 0, httpCount: 0 });
  });

  it('adopts an already-cached replacement HTTP session on concurrent 404 recovery without deleting the live sibling session', async () => {
    const activeSessions = new Set<string>();
    const deletedSessions: string[] = [];
    let initCount = 0;

    let notifyCallBHeld!: () => void;
    const callBHeld = new Promise<void>((r) => { notifyCallBHeld = r; });
    let releaseCallB404!: () => void;
    const callB404Gate = new Promise<void>((r) => { releaseCallB404 = r; });

    let notifyCallARetryInFlight!: () => void;
    const callARetryInFlight = new Promise<void>((r) => { notifyCallARetryInFlight = r; });
    let releaseCallARetry!: () => void;
    const callARetryGate = new Promise<void>((r) => { releaseCallARetry = r; });

    const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
      const sid = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'] : undefined;
      if (req.method === 'DELETE') {
        if (sid) {
          activeSessions.delete(sid);
          deletedSessions.push(sid);
        }
        res.writeHead(204);
        res.end();
        return;
      }

      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        void (async () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
            id?: number;
            method?: string;
            params?: { arguments?: { tag?: string } };
          };
          if (body.method === 'initialize') {
            const nextSid = `sid-${++initCount}`;
            activeSessions.add(nextSid);
            res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': nextSid });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }));
            return;
          }
          if (body.method === 'notifications/initialized') {
            res.writeHead(202);
            res.end();
            return;
          }
          const tag = body.params?.arguments?.tag ?? '';
          if (!sid || !activeSessions.has(sid)) {
            if (tag === 'B' && sid === 'sid-1') {
              notifyCallBHeld();
              await callB404Gate;
            }
            res.writeHead(404, { 'content-type': 'text/plain' });
            res.end('session expired');
            return;
          }
          if (tag === 'A' && sid === 'sid-2') {
            notifyCallARetryInFlight();
            await callARetryGate;
            if (!activeSessions.has(sid)) {
              res.writeHead(404, { 'content-type': 'text/plain' });
              res.end('session deleted mid-flight');
              return;
            }
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { content: [{ type: 'text', text: JSON.stringify({ sid, tag }) }] },
          }));
        })();
      });
    });

    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const addr = srv.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const cfg = { name: 'raceHttp', transport: 'http' as const, url: `http://127.0.0.1:${port}/mcp` };

    try {
      // 1. Warm up sid-1.
      const warm = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'ping', arguments: { tag: 'warm' } });
      expect(warm.ok).toBe(true);
      expect(initCount).toBe(1);

      // 2. Expire sid-1 and dispatch two concurrent calls on the warm session.
      activeSessions.delete('sid-1');
      const callA = invokeLocalMcpServer(cfg, 'tools/call', { name: 'ping', arguments: { tag: 'A' } });
      const callB = invokeLocalMcpServer(cfg, 'tools/call', { name: 'ping', arguments: { tag: 'B' } });

      // Wait until Call A has re-initialized sid-2 and its retry on sid-2 is in-flight, and Call B is holding on sid-1.
      await Promise.all([callARetryInFlight, callBHeld]);

      // 3. Release Call B's 404 on sid-1 while Call A is in-flight on sid-2.
      releaseCallB404();
      const resB = await callB;

      // 4. Release Call A's retry on sid-2.
      releaseCallARetry();
      const resA = await callA;

      expect(initCount).toBe(2);
      expect(deletedSessions).toEqual([]);
      expect(resA.ok).toBe(true);
      expect(resB.ok).toBe(true);
      expect(JSON.parse((resA.result as { content: Array<{ text: string }> }).content[0]!.text)).toEqual({ sid: 'sid-2', tag: 'A' });
      expect(JSON.parse((resB.result as { content: Array<{ text: string }> }).content[0]!.text)).toEqual({ sid: 'sid-2', tag: 'B' });
      expect(getLocalMcpPoolStats()).toEqual({ stdioCount: 0, httpCount: 1 });
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});

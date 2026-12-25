import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  configureLocalMcpPool,
  disposeLocalMcpPool,
  getLocalMcpPoolStats,
  invokeLocalMcpServer,
  loadLocalMcpServers,
  type LocalMcpServerConfig,
} from '../src/mcp-client.js';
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

function writeTestStdioServer(dir: string, filename = 'pool-mcp.mjs'): string {
  const scriptPath = join(dir, filename);
  writeFileSync(
    scriptPath,
    [
      "import { createInterface } from 'node:readline';",
      'const rl = createInterface({ input: process.stdin });',
      'let initCount = 0;',
      'let callCount = 0;',
      "rl.on('line', (line) => {",
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      "  if (msg.method === 'initialize') {",
      '    initCount += 1;',
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }) + '\\n');",
      "  } else if (msg.method === 'tools/list') {",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'probe', description: 'Return pid & counters' }] } }) + '\\n');",
      "  } else if (msg.method === 'tools/call') {",
      '    callCount += 1;',
      '    const args = msg.params?.arguments ?? {};',
      '    const delayMs = Number(args.delayMs ?? 0);',
      '    const respond = () => {',
      '      const payload = {',
      '        pid: process.pid,',
      '        cwd: process.cwd(),',
      '        initCount,',
      '        callCount,',
      '        tag: args.tag ?? null,',
      '        mode: process.env.TEST_MODE ?? null,',
      '      };',
      "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } }) + '\\n');",
      '    };',
      '    if (delayMs > 0) setTimeout(respond, delayMs);',
      '    else respond();',
      '  }',
      '});',
    ].join('\n'),
    'utf8',
  );
  return scriptPath;
}

function parseToolPayload(res: { ok: boolean; result?: unknown }): {
  pid: number;
  cwd?: string;
  initCount: number;
  callCount: number;
  tag: string | null;
  mode: string | null;
} {
  const content = (res.result as { content?: { text?: string }[] } | undefined)?.content;
  return JSON.parse(content?.[0]?.text ?? '{}');
}

afterEach(() => {
  disposeLocalMcpPool();
  configureLocalMcpPool();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('Managed Persistent MCP Connection Pool & HTTP Session Cache', () => {
  it('reuses 1 stdio process and 1 initialize handshake across 10 consecutive calls, and skips pooling when pooled=false', async () => {
    const dir = makeTempDir('osmat-mcp-pool-');
    const script = writeTestStdioServer(dir);
    const cfg: LocalMcpServerConfig = {
      name: 'pool-stdio',
      transport: 'stdio',
      command: process.execPath,
      args: [script],
    };

    const oneShot = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'probe', arguments: { tag: 'oneshot' } }, { pooled: false });
    expect(oneShot.ok).toBe(true);
    const oneShotPid = parseToolPayload(oneShot).pid;
    expect(getLocalMcpPoolStats().stdioCount).toBe(0);
    await expect.poll(() => isPidAlive(oneShotPid), { timeout: 2000 }).toBe(false);

    const pids = new Set<number>();
    const initCounts: number[] = [];
    for (let i = 1; i <= 10; i++) {
      const res = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'probe', arguments: { tag: `call-${i}` } });
      expect(res.ok).toBe(true);
      const data = parseToolPayload(res);
      pids.add(data.pid);
      initCounts.push(data.initCount);
      expect(data.callCount).toBe(i);
      expect(data.tag).toBe(`call-${i}`);
    }

    expect(pids.size).toBe(1);
    expect(initCounts).toEqual(Array(10).fill(1));
    expect(getLocalMcpPoolStats().stdioCount).toBe(1);
  });

  it('multiplexes concurrent stdio calls over 1 warm process with out-of-order responses', async () => {
    const dir = makeTempDir('osmat-mcp-conc-');
    const script = writeTestStdioServer(dir);
    const cfg: LocalMcpServerConfig = {
      name: 'conc-stdio',
      transport: 'stdio',
      command: process.execPath,
      args: [script],
    };

    const results = await Promise.all([
      invokeLocalMcpServer(cfg, 'tools/call', { name: 'probe', arguments: { tag: 'slow', delayMs: 80 } }),
      invokeLocalMcpServer(cfg, 'tools/call', { name: 'probe', arguments: { tag: 'fast', delayMs: 5 } }),
      invokeLocalMcpServer(cfg, 'tools/call', { name: 'probe', arguments: { tag: 'mid', delayMs: 30 } }),
    ]);

    const parsed = results.map((r) => {
      expect(r.ok).toBe(true);
      return parseToolPayload(r);
    });
    expect(new Set(parsed.map((p) => p.pid)).size).toBe(1);
    expect(parsed.every((p) => p.initCount === 1)).toBe(true);
    expect(parsed.map((p) => p.tag)).toEqual(['slow', 'fast', 'mid']);
  });

  it('separates pooled stdio entries when config signature changes and canonicalizes env keys', async () => {
    const dir = makeTempDir('osmat-mcp-sig-');
    const script = writeTestStdioServer(dir);

    const r1 = await invokeLocalMcpServer(
      { name: 's', transport: 'stdio', command: process.execPath, args: [script], env: { TEST_MODE: 'alpha', B: '2', A: '1' } },
      'tools/call',
      { name: 'probe', arguments: {} },
    );
    const r2 = await invokeLocalMcpServer(
      { name: 's', transport: 'stdio', command: process.execPath, args: [script], env: { A: '1', TEST_MODE: 'alpha', B: '2' } },
      'tools/call',
      { name: 'probe', arguments: {} },
    );
    const r3 = await invokeLocalMcpServer(
      { name: 's', transport: 'stdio', command: process.execPath, args: [script], env: { TEST_MODE: 'beta' } },
      'tools/call',
      { name: 'probe', arguments: {} },
    );

    expect(r1.ok && r2.ok && r3.ok).toBe(true);
    const p1 = parseToolPayload(r1);
    const p2 = parseToolPayload(r2);
    const p3 = parseToolPayload(r3);
    expect(p1.pid).toBe(p2.pid);
    expect(p3.pid).not.toBe(p1.pid);
    expect(p3.mode).toBe('beta');
    expect(getLocalMcpPoolStats().stdioCount).toBe(2);
  });

  it('recovers transparently when a pooled stdio child process is killed between calls', async () => {
    const dir = makeTempDir('osmat-mcp-crash-');
    const script = writeTestStdioServer(dir);
    const cfg: LocalMcpServerConfig = {
      name: 'crash-stdio',
      transport: 'stdio',
      command: process.execPath,
      args: [script],
    };

    const first = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'probe', arguments: {} });
    expect(first.ok).toBe(true);
    const pid1 = parseToolPayload(first).pid;

    process.kill(pid1, 'SIGKILL');
    await expect.poll(() => isPidAlive(pid1), { timeout: 2000 }).toBe(false);

    const second = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'probe', arguments: {} });
    expect(second.ok).toBe(true);
    const pid2 = parseToolPayload(second).pid;
    expect(pid2).not.toBe(pid1);
  });

  it('honors per-call AbortSignal without killing a healthy shared stdio process', async () => {
    const dir = makeTempDir('osmat-mcp-abort-');
    const script = writeTestStdioServer(dir);
    const cfg: LocalMcpServerConfig = {
      name: 'abort-stdio',
      transport: 'stdio',
      command: process.execPath,
      args: [script],
    };

    const first = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'probe', arguments: {} });
    expect(first.ok).toBe(true);
    const pid1 = parseToolPayload(first).pid;

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    const aborted = await invokeLocalMcpServer(
      cfg,
      'tools/call',
      { name: 'probe', arguments: { delayMs: 400 } },
      { signal: ac.signal },
    );
    expect(aborted.ok).toBe(false);
    expect(aborted.error).toContain('aborted');

    const after = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'probe', arguments: {} });
    expect(after.ok).toBe(true);
    expect(parseToolPayload(after).pid).toBe(pid1);
  });

  it('evicts timed-out stdio process and respawns cleanly on next call', async () => {
    const dir = makeTempDir('osmat-mcp-timeout-');
    const script = writeTestStdioServer(dir);
    const baseCfg: LocalMcpServerConfig = {
      name: 'timeout-stdio',
      transport: 'stdio',
      command: process.execPath,
      args: [script],
      timeoutMs: 5_000,
    };

    const first = await invokeLocalMcpServer(baseCfg, 'tools/call', { name: 'probe', arguments: {} });
    expect(first.ok).toBe(true);
    const pid1 = parseToolPayload(first).pid;

    const timedOut = await invokeLocalMcpServer({ ...baseCfg, timeoutMs: 120 }, 'tools/call', { name: 'probe', arguments: { delayMs: 2_000 } });
    expect(timedOut.ok).toBe(false);
    expect(timedOut.error).toContain('timed out after 120ms');
    expect(getLocalMcpPoolStats().stdioCount).toBe(0);
    await expect.poll(() => isPidAlive(pid1), { timeout: 2000 }).toBe(false);

    const recovered = await invokeLocalMcpServer(baseCfg, 'tools/call', { name: 'probe', arguments: {} });
    expect(recovered.ok).toBe(true);
    expect(parseToolPayload(recovered).pid).not.toBe(pid1);
  });

  it('evicts idle stdio processes after idle TTL expires leaving zero orphans', async () => {
    configureLocalMcpPool({ idleTtlMs: 100 });
    const dir = makeTempDir('osmat-mcp-idle-');
    const script = writeTestStdioServer(dir);
    const cfg: LocalMcpServerConfig = {
      name: 'idle-stdio',
      transport: 'stdio',
      command: process.execPath,
      args: [script],
    };

    const res = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'probe', arguments: {} });
    expect(res.ok).toBe(true);
    const pid = parseToolPayload(res).pid;
    expect(getLocalMcpPoolStats().stdioCount).toBe(1);

    await expect.poll(() => getLocalMcpPoolStats().stdioCount, { timeout: 2000 }).toBe(0);
    await expect.poll(() => isPidAlive(pid), { timeout: 2000 }).toBe(false);
  });

  it('sends initialize + notifications/initialized once across 10 warm Streamable HTTP calls and sends DELETE on dispose', async () => {
    const methodsSeen: string[] = [];
    const deletedSessions: string[] = [];
    const seenSessionHeaders: (string | null)[] = [];

    const mockFetch: typeof fetch = async (_url, init) => {
      const headers = new Headers(init?.headers);
      if (init?.method === 'DELETE') {
        methodsSeen.push('DELETE');
        deletedSessions.push(headers.get('mcp-session-id') ?? '');
        return new Response(null, { status: 204 });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string };
      methodsSeen.push(body.method ?? 'unknown');
      if (body.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-warm-1' },
        });
      }
      if (body.method === 'notifications/initialized') {
        expect(headers.get('mcp-session-id')).toBe('sess-warm-1');
        return new Response(null, { status: 202 });
      }
      seenSessionHeaders.push(headers.get('mcp-session-id'));
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: `ok-${methodsSeen.length}` }] } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const cfg: LocalMcpServerConfig = { name: 'http-warm', transport: 'http', url: 'https://mcp.warm.test/rpc' };
    for (let i = 0; i < 10; i++) {
      const res = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'ping', arguments: {} }, { fetchImpl: mockFetch });
      expect(res.ok).toBe(true);
    }

    expect(methodsSeen.slice(0, 3)).toEqual(['initialize', 'notifications/initialized', 'tools/call']);
    expect(methodsSeen.filter((m) => m === 'initialize')).toHaveLength(1);
    expect(methodsSeen.filter((m) => m === 'notifications/initialized')).toHaveLength(1);
    expect(methodsSeen.filter((m) => m === 'tools/call')).toHaveLength(10);
    expect(seenSessionHeaders).toEqual(Array(10).fill('sess-warm-1'));

    disposeLocalMcpPool();
    await expect.poll(() => deletedSessions, { timeout: 1000 }).toEqual(['sess-warm-1']);
  });

  it('re-initializes once on HTTP 404 for expired session, but NEVER retries non-idempotent tools/call on HTTP 400', async () => {
    let sessionGen = 0;
    let activeSession = '';
    let initPosts = 0;
    let callPosts = 0;
    let rejectWithStatus: number | null = null;

    const mockFetch: typeof fetch = async (_url, init) => {
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string };
      if (body.method === 'initialize') {
        initPosts += 1;
        sessionGen += 1;
        activeSession = `sess-gen-${sessionGen}`;
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': activeSession },
        });
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      callPosts += 1;
      if (rejectWithStatus !== null && headers.get('mcp-session-id') !== activeSession) {
        return new Response('rejected', { status: rejectWithStatus });
      }
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: activeSession }] } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const cfg: LocalMcpServerConfig = { name: 'http-expiry', transport: 'http', url: 'https://mcp.expiry.test/rpc' };
    const r1 = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'ping', arguments: {} }, { fetchImpl: mockFetch });
    expect(r1.ok).toBe(true);
    expect(initPosts).toBe(1);
    expect(callPosts).toBe(1);

    // Expire session with HTTP 404 -> re-initializes once and succeeds
    activeSession = 'server-rotated-away';
    rejectWithStatus = 404;
    const r2 = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'ping', arguments: {} }, { fetchImpl: mockFetch });
    expect(r2.ok).toBe(true);
    expect(initPosts).toBe(2);
    expect(callPosts).toBe(3);

    // HTTP 400 MUST NOT retry non-idempotent tools/call (only 1 attempt, no re-init)
    activeSession = 'server-rotated-again';
    rejectWithStatus = 400;
    const r3 = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'transfer', arguments: { amount: 1 } }, { fetchImpl: mockFetch });
    expect(r3.ok).toBe(false);
    expect(r3.error).toContain('HTTP 400');
    expect(initPosts).toBe(2);
    expect(callPosts).toBe(4);
  });

  it('decouples single-flight HTTP initialization from Caller A AbortSignal so Caller B succeeds', async () => {
    let releaseInit!: () => void;
    const initGate = new Promise<void>((r) => { releaseInit = r; });
    let initCalls = 0;

    const mockFetch: typeof fetch = async (_url, init) => {
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string };
      if (body.method === 'initialize') {
        initCalls += 1;
        await initGate;
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': 'sf-sess-1' },
        });
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'caller-b-ok' }] } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const cfg: LocalMcpServerConfig = { name: 'http-sf', transport: 'http', url: 'https://mcp.singleflight.test/rpc' };
    const acA = new AbortController();
    const pA = invokeLocalMcpServer(cfg, 'tools/call', { name: 'a', arguments: {} }, { fetchImpl: mockFetch, signal: acA.signal });
    const pB = invokeLocalMcpServer(cfg, 'tools/call', { name: 'b', arguments: {} }, { fetchImpl: mockFetch });

    // Caller A aborts while single-flight initialize is still in progress
    acA.abort();
    const resA = await pA;
    expect(resA.ok).toBe(false);
    expect(resA.error).toContain('aborted');

    // Release shared initialize -> Caller B completes cleanly without re-initializing
    releaseInit();
    const resB = await pB;
    expect(resB.ok).toBe(true);
    expect(initCalls).toBe(1);
  });

  it('isolates cached HTTP sessions across distinct custom fetchImpl overrides and clears on disposeLocalMcpPool', async () => {
    const createMockFetch = (sid: string) => {
      let inits = 0;
      const fn: typeof fetch = async (_url, init) => {
        if (init?.method === 'DELETE') return new Response(null, { status: 204 });
        const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string };
        if (body.method === 'initialize') {
          inits += 1;
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }), {
            status: 200,
            headers: { 'content-type': 'application/json', 'mcp-session-id': sid },
          });
        }
        if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
        const sentSid = new Headers(init?.headers).get('mcp-session-id');
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: sentSid ?? 'none' }] } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      };
      return { fn, getInits: () => inits };
    };

    const cfg: LocalMcpServerConfig = { name: 'iso', transport: 'http', url: 'https://mcp.same-url.test/rpc' };
    const a = createMockFetch('sess-A');
    const b = createMockFetch('sess-B');

    const resA = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'x', arguments: {} }, { fetchImpl: a.fn });
    const resB = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'x', arguments: {} }, { fetchImpl: b.fn });
    expect(resA.ok && resB.ok).toBe(true);
    expect(a.getInits()).toBe(1);
    expect(b.getInits()).toBe(1);
    expect(getLocalMcpPoolStats(a.fn).httpCount).toBe(1);
    expect(getLocalMcpPoolStats(b.fn).httpCount).toBe(1);

    const dir = makeTempDir('osmat-mcp-dispose-');
    const script = writeTestStdioServer(dir);
    const stdioRes = await invokeLocalMcpServer(
      { name: 'disp', transport: 'stdio', command: process.execPath, args: [script] },
      'tools/call',
      { name: 'probe', arguments: {} },
    );
    expect(stdioRes.ok).toBe(true);
    const pid = parseToolPayload(stdioRes).pid;

    disposeLocalMcpPool();
    expect(getLocalMcpPoolStats()).toEqual({ stdioCount: 0, httpCount: 0 });
    expect(getLocalMcpPoolStats(a.fn).httpCount).toBe(0);
    await expect.poll(() => isPidAlive(pid), { timeout: 2000 }).toBe(false);
  });

  it('enforces bounded LRU pool capacity for stdio processes', async () => {
    configureLocalMcpPool({ maxStdioEntries: 2 });
    const dir = makeTempDir('osmat-mcp-lru-');
    const script = writeTestStdioServer(dir);

    const r1 = await invokeLocalMcpServer(
      { name: 's1', transport: 'stdio', command: process.execPath, args: [script], env: { TEST_MODE: '1' } },
      'tools/call',
      { name: 'probe', arguments: {} },
    );
    const r2 = await invokeLocalMcpServer(
      { name: 's2', transport: 'stdio', command: process.execPath, args: [script], env: { TEST_MODE: '2' } },
      'tools/call',
      { name: 'probe', arguments: {} },
    );
    const r3 = await invokeLocalMcpServer(
      { name: 's3', transport: 'stdio', command: process.execPath, args: [script], env: { TEST_MODE: '3' } },
      'tools/call',
      { name: 'probe', arguments: {} },
    );

    expect(r1.ok && r2.ok && r3.ok).toBe(true);
    expect(getLocalMcpPoolStats().stdioCount).toBe(2);
    const pid1 = parseToolPayload(r1).pid;
    await expect.poll(() => isPidAlive(pid1), { timeout: 2000 }).toBe(false);
  });

  it('isolates project stdio cwd per workspace without changing home server cwd', async () => {
    const root = makeTempDir('osmat-mcp-cwd-');
    const homeA = join(root, 'home-a');
    const projA = join(root, 'proj-a');
    const projB = join(root, 'proj-b');
    const subB = join(projB, 'sub');
    mkdirSync(homeA, { recursive: true });
    mkdirSync(join(projA, '.Osmat'), { recursive: true });
    mkdirSync(join(projB, '.Osmat'), { recursive: true });
    mkdirSync(subB, { recursive: true });
    const script = writeTestStdioServer(root);

    writeFileSync(
      join(homeA, 'mcp.json'),
      JSON.stringify({ mcpServers: { homeSrv: { command: process.execPath, args: [script] } } }),
      'utf8',
    );
    writeFileSync(
      join(projA, '.Osmat', 'mcp.json'),
      JSON.stringify({ mcpServers: { worker: { command: process.execPath, args: [script] } } }),
      'utf8',
    );
    writeFileSync(
      join(projB, '.Osmat', 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          worker: { command: process.execPath, args: [script] },
          relWorker: { command: process.execPath, args: [script], cwd: './sub' },
        },
      }),
      'utf8',
    );

    approveProjectMcpConfig(projA, homeA);
    approveProjectMcpConfig(projB, homeA);
    const serversA = loadLocalMcpServers({ osmatHomeDir: homeA, workspaceRoot: projA });
    const serversB = loadLocalMcpServers({ osmatHomeDir: homeA, workspaceRoot: projB });
    expect(serversA.find((s) => s.name === 'homeSrv')?.cwd).toBeUndefined();
    const workerA = serversA.find((s) => s.name === 'worker')!;
    const workerB = serversB.find((s) => s.name === 'worker')!;
    const relWorkerB = serversB.find((s) => s.name === 'relWorker')!;
    expect(workerA.cwd).toBe(resolve(projA));
    expect(workerB.cwd).toBe(resolve(projB));
    expect(relWorkerB.cwd).toBe(resolve(subB));

    const [resA, resB] = await Promise.all([
      invokeLocalMcpServer(workerA, 'tools/call', { name: 'probe', arguments: {} }),
      invokeLocalMcpServer(workerB, 'tools/call', { name: 'probe', arguments: {} }),
    ]);
    expect(resA.ok && resB.ok).toBe(true);
    const dataA = parseToolPayload(resA);
    const dataB = parseToolPayload(resB);
    expect(dataA.pid).not.toBe(dataB.pid);
    expect(realpathSync(dataA.cwd!)).toBe(realpathSync(projA));
    expect(realpathSync(dataB.cwd!)).toBe(realpathSync(projB));
    expect(getLocalMcpPoolStats().stdioCount).toBe(2);
  });

  it('evicts disabled or removed stdio and HTTP servers immediately without harming other active scopes', async () => {
    const root = makeTempDir('osmat-mcp-evict-');
    const homeA = join(root, 'home-a');
    const homeB = join(root, 'home-b');
    const projA = join(root, 'proj-a');
    const projB = join(root, 'proj-b');
    mkdirSync(homeA, { recursive: true });
    mkdirSync(homeB, { recursive: true });
    mkdirSync(join(projA, '.Osmat'), { recursive: true });
    mkdirSync(join(projB, '.Osmat'), { recursive: true });
    const script = writeTestStdioServer(root);

    const deletedSessions: string[] = [];
    let sessionSeq = 0;
    const httpSrv = createServer((req, res) => {
      const sid = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'] : '';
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
          const nextSid = `evict-sid-${++sessionSeq}`;
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': nextSid });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }));
          return;
        }
        if (body.method === 'notifications/initialized') {
          res.writeHead(202);
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: sid || 'ok' }] } }));
      });
    });
    await new Promise<void>((r) => httpSrv.listen(0, '127.0.0.1', r));
    const addr = httpSrv.address();
    const httpUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/mcp`;

    try {
      writeFileSync(join(homeA, 'mcp.json'), JSON.stringify({ mcpServers: { sharedHttp: { url: httpUrl } } }), 'utf8');
      writeFileSync(join(homeB, 'mcp.json'), JSON.stringify({ mcpServers: { sharedHttp: { url: httpUrl } } }), 'utf8');
      writeFileSync(
        join(projA, '.Osmat', 'mcp.json'),
        JSON.stringify({
          mcpServers: {
            projStdio: { command: process.execPath, args: [script] },
            projHttp: { url: httpUrl, headers: { 'x-proj': 'a' } },
          },
        }),
        'utf8',
      );
      writeFileSync(join(projB, '.Osmat', 'mcp.json'), JSON.stringify({ mcpServers: {} }), 'utf8');

      approveProjectMcpConfig(projA, homeA);
      approveProjectMcpConfig(projB, homeB);
      const listA = loadLocalMcpServers({ osmatHomeDir: homeA, workspaceRoot: projA });
      const listB = loadLocalMcpServers({ osmatHomeDir: homeB, workspaceRoot: projB });
      const stdioRes = await invokeLocalMcpServer(listA.find((s) => s.name === 'projStdio')!, 'tools/call', { name: 'probe', arguments: {} });
      const projHttpRes = await invokeLocalMcpServer(listA.find((s) => s.name === 'projHttp')!, 'tools/call', { name: 'ping', arguments: {} });
      const sharedRes = await invokeLocalMcpServer(listB.find((s) => s.name === 'sharedHttp')!, 'tools/call', { name: 'ping', arguments: {} });
      expect(stdioRes.ok && projHttpRes.ok && sharedRes.ok).toBe(true);
      const stdioPid = parseToolPayload(stdioRes).pid;
      expect(getLocalMcpPoolStats()).toEqual({ stdioCount: 1, httpCount: 2 });

      // Disable all three in projA -> projStdio & projHttp evict immediately, sharedHttp stays alive for projB
      writeFileSync(
        join(projA, '.Osmat', 'mcp.json'),
        JSON.stringify({
          mcpServers: {
            projStdio: { disabled: true },
            projHttp: { enabled: false },
            sharedHttp: { disabled: true },
          },
        }),
        'utf8',
      );
      approveProjectMcpConfig(projA, homeA);
      expect(loadLocalMcpServers({ osmatHomeDir: homeA, workspaceRoot: projA, allowProjectOverride: true })).toEqual([]);
      expect(getLocalMcpPoolStats()).toEqual({ stdioCount: 0, httpCount: 1 });
      await expect.poll(() => isPidAlive(stdioPid), { timeout: 2000 }).toBe(false);
      await expect.poll(() => deletedSessions, { timeout: 2000 }).toEqual(['evict-sid-1']);

      // Remove sharedHttp from homeB -> last scope reference gone, evicts immediately with DELETE
      writeFileSync(join(homeB, 'mcp.json'), JSON.stringify({ mcpServers: {} }), 'utf8');
      expect(loadLocalMcpServers({ osmatHomeDir: homeB, workspaceRoot: projB })).toEqual([]);
      expect(getLocalMcpPoolStats()).toEqual({ stdioCount: 0, httpCount: 0 });
      await expect.poll(() => deletedSessions, { timeout: 2000 }).toEqual(['evict-sid-1', 'evict-sid-2']);
    } finally {
      await new Promise<void>((r) => httpSrv.close(() => r()));
    }
  });

  it('prevents in-flight HTTP initialize from repopulating pool after disposeLocalMcpPool', async () => {
    const deletedSessions: string[] = [];
    let notifyInitStarted!: () => void;
    const initStarted = new Promise<void>((r) => { notifyInitStarted = r; });
    let releaseInit!: () => void;
    const initGate = new Promise<void>((r) => { releaseInit = r; });

    const httpSrv = createServer((req, res) => {
      const sid = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'] : '';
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
          notifyInitStarted();
          void initGate.then(() => {
            res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'race-sid-1' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }));
          });
          return;
        }
        if (body.method === 'notifications/initialized') {
          res.writeHead(202);
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'unexpected' }] } }));
      });
    });
    await new Promise<void>((r) => httpSrv.listen(0, '127.0.0.1', r));
    const addr = httpSrv.address();
    const httpUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/mcp`;

    try {
      const cfg: LocalMcpServerConfig = { name: 'http-race', transport: 'http', url: httpUrl };
      const pending = invokeLocalMcpServer(cfg, 'tools/call', { name: 'ping', arguments: {} });
      await initStarted;
      disposeLocalMcpPool();
      releaseInit();

      const res = await pending;
      expect(res.ok).toBe(false);
      expect(getLocalMcpPoolStats().httpCount).toBe(0);
      await expect.poll(() => deletedSessions, { timeout: 2000 }).toEqual(['race-sid-1']);
    } finally {
      await new Promise<void>((r) => httpSrv.close(() => r()));
    }
  });

  it('reaps wrapper and grandchild processes on stdio timeout, dispose, and one-shot completion', async () => {
    const dir = makeTempDir('osmat-mcp-tree-');
    const wrapperScript = join(dir, 'wrapper-mcp.mjs');
    writeFileSync(
      wrapperScript,
      [
        "import { spawn } from 'node:child_process';",
        "import { createInterface } from 'node:readline';",
        "const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore' });",
        'const rl = createInterface({ input: process.stdin });',
        "rl.on('line', (line) => {",
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        "  if (msg.method === 'initialize') {",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }) + '\\n');",
        "  } else if (msg.method === 'tools/call') {",
        '    const delayMs = Number(msg.params?.arguments?.delayMs ?? 0);',
        '    const send = () => process.stdout.write(JSON.stringify({ jsonrpc: \'2.0\', id: msg.id, result: { content: [{ type: \'text\', text: JSON.stringify({ pid: process.pid, childPid: grandchild.pid }) }] } }) + \'\\n\');',
        '    if (delayMs > 0) setTimeout(send, delayMs);',
        '    else send();',
        '  }',
        '});',
      ].join('\n'),
      'utf8',
    );

    const cfg: LocalMcpServerConfig = {
      name: 'wrapper-stdio',
      transport: 'stdio',
      command: process.execPath,
      args: [wrapperScript],
      timeoutMs: 5_000,
    };

    const oneShot = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'probe', arguments: {} }, { pooled: false });
    expect(oneShot.ok).toBe(true);
    const oneShotData = JSON.parse((oneShot.result as { content: { text: string }[] }).content[0].text) as { pid: number; childPid: number };
    await expect.poll(() => isPidAlive(oneShotData.pid), { timeout: 2000 }).toBe(false);
    await expect.poll(() => isPidAlive(oneShotData.childPid), { timeout: 2000 }).toBe(false);

    const pooled = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'probe', arguments: {} });
    expect(pooled.ok).toBe(true);
    const pooledData = JSON.parse((pooled.result as { content: { text: string }[] }).content[0].text) as { pid: number; childPid: number };
    expect(isPidAlive(pooledData.pid)).toBe(true);
    expect(isPidAlive(pooledData.childPid)).toBe(true);

    const timedOut = await invokeLocalMcpServer({ ...cfg, timeoutMs: 120 }, 'tools/call', { name: 'probe', arguments: { delayMs: 2_000 } });
    expect(timedOut.ok).toBe(false);
    await expect.poll(() => isPidAlive(pooledData.pid), { timeout: 2000 }).toBe(false);
    await expect.poll(() => isPidAlive(pooledData.childPid), { timeout: 2000 }).toBe(false);
  });
});

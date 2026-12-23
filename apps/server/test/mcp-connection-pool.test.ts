import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  configureLocalMcpPool,
  disposeLocalMcpPool,
  getLocalMcpPoolStats,
  invokeLocalMcpServer,
  type LocalMcpServerConfig,
} from '../src/mcp-client.js';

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
  it('reuses 1 stdio process and 1 initialize handshake across 10 consecutive calls', async () => {
    const dir = makeTempDir('osmat-mcp-pool-');
    const script = writeTestStdioServer(dir);
    const cfg: LocalMcpServerConfig = {
      name: 'pool-stdio',
      transport: 'stdio',
      command: process.execPath,
      args: [script],
    };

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
    const cfg: LocalMcpServerConfig = {
      name: 'timeout-stdio',
      transport: 'stdio',
      command: process.execPath,
      args: [script],
      timeoutMs: 120,
    };

    const first = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'probe', arguments: {} });
    expect(first.ok).toBe(true);
    const pid1 = parseToolPayload(first).pid;

    const timedOut = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'probe', arguments: { delayMs: 2_000 } });
    expect(timedOut.ok).toBe(false);
    expect(timedOut.error).toContain('timed out after 120ms');
    expect(getLocalMcpPoolStats().stdioCount).toBe(0);
    await expect.poll(() => isPidAlive(pid1), { timeout: 2000 }).toBe(false);

    const recovered = await invokeLocalMcpServer({ ...cfg, timeoutMs: 5_000 }, 'tools/call', { name: 'probe', arguments: {} });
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

  it('sends 11 POSTs with 1 initialize across 10 consecutive Streamable HTTP calls', async () => {
    let totalPosts = 0;
    let initPosts = 0;
    const seenSessionHeaders: (string | null)[] = [];

    const mockFetch: typeof fetch = async (_url, init) => {
      totalPosts += 1;
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string };
      if (body.method === 'initialize') {
        initPosts += 1;
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-warm-1' },
        });
      }
      seenSessionHeaders.push(headers.get('mcp-session-id'));
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: `ok-${totalPosts}` }] } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const cfg: LocalMcpServerConfig = { name: 'http-warm', transport: 'http', url: 'https://mcp.warm.test/rpc' };
    for (let i = 0; i < 10; i++) {
      const res = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'ping', arguments: {} }, { fetchImpl: mockFetch });
      expect(res.ok).toBe(true);
    }

    expect(totalPosts).toBe(11);
    expect(initPosts).toBe(1);
    expect(seenSessionHeaders).toEqual(Array(10).fill('sess-warm-1'));
  });

  it('automatically re-initializes once when HTTP server rejects a stale session with 404 or 400', async () => {
    let sessionGen = 0;
    let activeSession = '';
    let initPosts = 0;
    let rejectWithStatus: number | null = null;

    const mockFetch: typeof fetch = async (_url, init) => {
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
      if (rejectWithStatus !== null && headers.get('mcp-session-id') !== activeSession) {
        return new Response('session expired', { status: rejectWithStatus });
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

    // Expire session with HTTP 404
    activeSession = 'server-rotated-away';
    rejectWithStatus = 404;
    const r2 = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'ping', arguments: {} }, { fetchImpl: mockFetch });
    expect(r2.ok).toBe(true);
    expect(initPosts).toBe(2);

    // Expire session with HTTP 400
    activeSession = 'server-rotated-again';
    rejectWithStatus = 400;
    const r3 = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'ping', arguments: {} }, { fetchImpl: mockFetch });
    expect(r3.ok).toBe(true);
    expect(initPosts).toBe(3);
  });

  it('isolates cached HTTP sessions across distinct custom fetchImpl overrides and clears on disposeLocalMcpPool', async () => {
    const createMockFetch = (sid: string) => {
      let inits = 0;
      const fn: typeof fetch = async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string };
        if (body.method === 'initialize') {
          inits += 1;
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }), {
            status: 200,
            headers: { 'content-type': 'application/json', 'mcp-session-id': sid },
          });
        }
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
});

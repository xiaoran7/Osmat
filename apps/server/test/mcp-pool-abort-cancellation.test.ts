import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
import { acquireStdioConnection } from '../src/mcp-pool.js';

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

function parseToolPayload<T = Record<string, unknown>>(res: { ok: boolean; result?: unknown }): T {
  const content = (res.result as { content?: { text?: string }[] } | undefined)?.content;
  return JSON.parse(content?.[0]?.text ?? '{}') as T;
}

function readJsonLines<T = Record<string, unknown>>(logPath: string): T[] {
  try {
    return readFileSync(logPath, 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as T);
  } catch {
    return [];
  }
}

function writeAbortTestStdioServer(
  dir: string,
  options: {
    mode: 'serial-cancellable' | 'serial-wedged' | 'concurrent';
    initDelayMs?: number;
    logPath?: string;
  },
): string {
  const scriptPath = join(dir, `abort-mcp-${options.mode}.mjs`);
  const initDelayMs = options.initDelayMs ?? 0;
  const logPath = options.logPath ?? '';
  writeFileSync(
    scriptPath,
    [
      "import { appendFileSync } from 'node:fs';",
      "import { createInterface } from 'node:readline';",
      `const MODE = ${JSON.stringify(options.mode)};`,
      `const INIT_DELAY_MS = ${initDelayMs};`,
      `const LOG_PATH = ${JSON.stringify(logPath)};`,
      'const rl = createInterface({ input: process.stdin });',
      'let initCount = 0;',
      'let busy = false;',
      'let activeTask = null;',
      'const queue = [];',
      'const cancelledIds = [];',
      'function record(entry) {',
      "  if (LOG_PATH) appendFileSync(LOG_PATH, JSON.stringify({ pid: process.pid, ...entry }) + '\\n', 'utf8');",
      '}',
      'function send(obj) {',
      "  process.stdout.write(JSON.stringify(obj) + '\\n');",
      '}',
      'function respondTool(msg) {',
      '  const args = msg.params?.arguments ?? {};',
      '  const payload = {',
      '    pid: process.pid,',
      '    initCount,',
      '    tag: args.tag ?? null,',
      '    cancelledIds: [...cancelledIds],',
      '  };',
      "  send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } });",
      '}',
      'function runNextSerial() {',
      '  if (busy || queue.length === 0) return;',
      '  const msg = queue.shift();',
      '  busy = true;',
      '  const delayMs = Number(msg.params?.arguments?.delayMs ?? 0);',
      '  const done = () => {',
      '    activeTask = null;',
      '    busy = false;',
      '    respondTool(msg);',
      '    runNextSerial();',
      '  };',
      '  if (delayMs > 0) {',
      '    const timer = setTimeout(done, delayMs);',
      '    activeTask = { id: msg.id, timer };',
      '  } else {',
      '    done();',
      '  }',
      '}',
      "rl.on('line', (line) => {",
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      '  record({ method: msg.method ?? null, id: msg.id ?? null, params: msg.params ?? null });',
      "  if (msg.method === 'initialize') {",
      '    initCount += 1;',
      '    const reply = () => send({ jsonrpc: \'2.0\', id: msg.id, result: { protocolVersion: \'2025-03-26\', capabilities: { tools: {} } } });',
      '    if (INIT_DELAY_MS > 0) setTimeout(reply, INIT_DELAY_MS);',
      '    else reply();',
      '    return;',
      '  }',
      "  if (msg.method === 'notifications/cancelled') {",
      '    const reqId = msg.params?.requestId;',
      '    cancelledIds.push(reqId);',
      "    if (MODE === 'serial-cancellable' && activeTask && activeTask.id === reqId) {",
      '      clearTimeout(activeTask.timer);',
      '      activeTask = null;',
      '      busy = false;',
      "      send({ jsonrpc: '2.0', id: reqId, error: { code: -32800, message: 'Cancelled by client' } });",
      '      runNextSerial();',
      '    }',
      '    return;',
      '  }',
      "  if (msg.method === 'tools/call') {",
      "    if (MODE === 'concurrent') {",
      '      const delayMs = Number(msg.params?.arguments?.delayMs ?? 0);',
      '      if (delayMs > 0) setTimeout(() => respondTool(msg), delayMs);',
      '      else respondTool(msg);',
      '      return;',
      '    }',
      '    queue.push(msg);',
      '    runNextSerial();',
      '  }',
      '});',
    ].join('\n'),
    'utf8',
  );
  return scriptPath;
}

afterEach(async () => {
  await disposeLocalMcpPool();
  configureLocalMcpPool();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('PooledStdioConnection abort cancellation and liveness eviction', () => {
  it('sends notifications/cancelled to a serial server that honors cancellation and keeps warm worker reuse', async () => {
    const dir = makeTempDir('osmat-mcp-cancel-ok-');
    const logPath = join(dir, 'events.jsonl');
    const script = writeAbortTestStdioServer(dir, { mode: 'serial-cancellable', logPath });
    const cfg: LocalMcpServerConfig = {
      name: 'serial-cancellable',
      transport: 'stdio',
      command: process.execPath,
      args: [script],
      timeoutMs: 2_000,
    };

    const warm = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'probe', arguments: { tag: 'warm' } });
    expect(warm.ok).toBe(true);
    const pid1 = parseToolPayload<{ pid: number }>(warm).pid;

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    const aborted = await invokeLocalMcpServer(
      cfg,
      'tools/call',
      { name: 'slow_tool', arguments: { tag: 'slow', delayMs: 5_000 } },
      { signal: ac.signal },
    );
    expect(aborted.ok).toBe(false);
    expect(aborted.error).toContain('aborted');

    const fast = await invokeLocalMcpServer(
      cfg,
      'tools/call',
      { name: 'fast_tool', arguments: { tag: 'fast', delayMs: 0 } },
    );
    expect(fast.ok).toBe(true);
    const fastPayload = parseToolPayload<{ pid: number; tag: string; cancelledIds: number[] }>(fast);
    expect(fastPayload.pid).toBe(pid1);
    expect(fastPayload.tag).toBe('fast');
    expect(fastPayload.cancelledIds.length).toBe(1);
    expect(getLocalMcpPoolStats().stdioCount).toBe(1);

    const events = readJsonLines<{ method: string | null; id: number | null; params?: { requestId?: number; reason?: string } }>(logPath);
    const slowReq = events.find((e) => e.method === 'tools/call' && e.id === fastPayload.cancelledIds[0]);
    const cancelNotif = events.find((e) => e.method === 'notifications/cancelled');
    expect(slowReq).toBeDefined();
    expect(cancelNotif?.params?.requestId).toBe(slowReq?.id);
    expect(cancelNotif?.params?.reason).toContain('aborted');
  });

  it('evicts an unresponsive serial server after the bounded abort grace window so subsequent calls recover', async () => {
    const dir = makeTempDir('osmat-mcp-cancel-wedged-');
    const logPath = join(dir, 'events.jsonl');
    const script = writeAbortTestStdioServer(dir, { mode: 'serial-wedged', logPath });
    const cfg: LocalMcpServerConfig = {
      name: 'serial-wedged',
      transport: 'stdio',
      command: process.execPath,
      args: [script],
      timeoutMs: 300,
    };

    const warm = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'probe', arguments: { tag: 'warm' } });
    expect(warm.ok).toBe(true);
    const pid1 = parseToolPayload<{ pid: number }>(warm).pid;

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    const aborted = await invokeLocalMcpServer(
      cfg,
      'tools/call',
      { name: 'slow_tool', arguments: { tag: 'slow', delayMs: 10_000 } },
      { signal: ac.signal },
    );
    expect(aborted.ok).toBe(false);
    expect(aborted.error).toContain('aborted');

    // Worker ignores notifications/cancelled and produces no response -> evicted after bounded grace window.
    await expect.poll(() => getLocalMcpPoolStats().stdioCount, { timeout: 2_000 }).toBe(0);
    await expect.poll(() => isPidAlive(pid1), { timeout: 2_000 }).toBe(false);

    const events = readJsonLines<{ method: string | null; params?: { requestId?: number } }>(logPath);
    expect(events.some((e) => e.method === 'notifications/cancelled')).toBe(true);

    // Subsequent call spawns a fresh worker and succeeds without blocking on the wedged worker.
    const recovered = await invokeLocalMcpServer(
      { ...cfg, timeoutMs: 2_000 },
      'tools/call',
      { name: 'fast_tool', arguments: { tag: 'recovered' } },
    );
    expect(recovered.ok).toBe(true);
    const payload = parseToolPayload<{ pid: number; tag: string }>(recovered);
    expect(payload.pid).not.toBe(pid1);
    expect(payload.tag).toBe('recovered');
  });

  it('preserves warm worker reuse for a concurrent healthy server when one of two in-flight calls aborts', async () => {
    const dir = makeTempDir('osmat-mcp-cancel-conc-');
    const script = writeAbortTestStdioServer(dir, { mode: 'concurrent' });
    const cfg: LocalMcpServerConfig = {
      name: 'concurrent-healthy',
      transport: 'stdio',
      command: process.execPath,
      args: [script],
      timeoutMs: 250,
    };

    const warm = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'probe', arguments: { tag: 'warm' } });
    expect(warm.ok).toBe(true);
    const pid1 = parseToolPayload<{ pid: number }>(warm).pid;

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 40);

    // Call 1 aborts quickly while Call 2 stays in flight longer than Call 1's timeoutMs (250ms).
    const [aborted, survivor] = await Promise.all([
      invokeLocalMcpServer(
        cfg,
        'tools/call',
        { name: 'slow_tool', arguments: { tag: 'aborted', delayMs: 2_000 } },
        { signal: ac.signal },
      ),
      invokeLocalMcpServer(
        { ...cfg, timeoutMs: 2_000 },
        'tools/call',
        { name: 'probe', arguments: { tag: 'survivor', delayMs: 400 } },
      ),
    ]);

    expect(aborted.ok).toBe(false);
    expect(aborted.error).toContain('aborted');
    expect(survivor.ok).toBe(true);
    expect(parseToolPayload<{ pid: number; tag: string }>(survivor)).toMatchObject({
      pid: pid1,
      tag: 'survivor',
    });

    const after = await invokeLocalMcpServer(
      { ...cfg, timeoutMs: 2_000 },
      'tools/call',
      { name: 'probe', arguments: { tag: 'after' } },
    );
    expect(after.ok).toBe(true);
    expect(parseToolPayload<{ pid: number }>(after).pid).toBe(pid1);
    expect(getLocalMcpPoolStats().stdioCount).toBe(1);
  });

  it('does not send notifications/cancelled or arm grace eviction when aborted before initialize completes', async () => {
    const dir = makeTempDir('osmat-mcp-cancel-init-');
    const logPath = join(dir, 'events.jsonl');
    const script = writeAbortTestStdioServer(dir, {
      mode: 'serial-cancellable',
      initDelayMs: 200,
      logPath,
    });
    const cfg: LocalMcpServerConfig = {
      name: 'slow-init',
      transport: 'stdio',
      command: process.execPath,
      args: [script],
      timeoutMs: 2_000,
    };

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 40);
    const abortedDuringInit = await invokeLocalMcpServer(
      cfg,
      'tools/call',
      { name: 'probe', arguments: { tag: 'during-init' } },
      { signal: ac.signal },
    );
    expect(abortedDuringInit.ok).toBe(false);
    expect(abortedDuringInit.error).toContain('aborted');

    // Wait for initialize to complete and verify the worker was neither cancelled nor evicted.
    await new Promise((r) => setTimeout(r, 320));
    expect(getLocalMcpPoolStats().stdioCount).toBe(1);

    const events = readJsonLines<{ method: string | null }>(logPath);
    expect(events.some((e) => e.method === 'initialize')).toBe(true);
    expect(events.some((e) => e.method === 'notifications/cancelled')).toBe(false);
    expect(events.some((e) => e.method === 'tools/call')).toBe(false);

    const followUp = await invokeLocalMcpServer(
      cfg,
      'tools/call',
      { name: 'probe', arguments: { tag: 'after-init' } },
    );
    expect(followUp.ok).toBe(true);
    expect(parseToolPayload<{ initCount: number; tag: string }>(followUp)).toMatchObject({
      initCount: 1,
      tag: 'after-init',
    });
  });

  it('immediately evicts the worker on abort if sending notifications/cancelled fails on a closed pipe', async () => {
    const dir = makeTempDir('osmat-mcp-cancel-pipe-');
    const script = writeAbortTestStdioServer(dir, { mode: 'serial-wedged' });
    const cfg: LocalMcpServerConfig = {
      name: 'broken-pipe-abort',
      transport: 'stdio',
      command: process.execPath,
      args: [script],
      timeoutMs: 2_000,
    };

    const conn = acquireStdioConnection(cfg);
    const warm = await conn.call('tools/call', { name: 'probe', arguments: { tag: 'warm' } }, 2_000);
    expect(warm.ok).toBe(true);
    const pid1 = parseToolPayload<{ pid: number }>(warm).pid;

    const ac = new AbortController();
    const slowPromise = conn.call(
      'tools/call',
      { name: 'slow_tool', arguments: { tag: 'slow', delayMs: 10_000 } },
      5_000,
      ac.signal,
    );
    await new Promise((r) => setTimeout(r, 40));

    // Close stdin so sendFrame returns false when onAbort tries to send notifications/cancelled.
    conn.child.stdin?.destroy();
    ac.abort();

    const aborted = await slowPromise;
    expect(aborted.ok).toBe(false);
    expect(aborted.error).toContain('aborted');
    expect(getLocalMcpPoolStats().stdioCount).toBe(0);
    await expect.poll(() => isPidAlive(pid1), { timeout: 2_000 }).toBe(false);
  });
});

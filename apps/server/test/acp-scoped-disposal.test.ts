import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_DIY_PROFILE } from '@osmat/plugins';
import { OsmatAcpServer } from '../src/acp-server.js';
import { sharedBgProcessManager, stopAllBackgroundProcesses } from '../src/bg-process-manager.js';
import {
  disposeLocalMcpPool,
  getLocalMcpPoolStats,
  invokeLocalMcpServer,
  loadLocalMcpServers,
} from '../src/mcp-client.js';

const tempDirs: string[] = [];
const spawnedPids = new Set<number>();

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

function assertPidExited(pid: number): void {
  let errCode: string | undefined;
  try {
    process.kill(pid, 0);
  } catch (err) {
    errCode = (err as NodeJS.ErrnoException).code;
  }
  expect(errCode).toBe('ESRCH');
}

function buildHoldCommand(holdScript: string, pidFile: string): string {
  const base = `"${process.execPath}" "${holdScript}" "${pidFile}"`;
  return process.platform === 'win32' ? `& ${base}` : base;
}

function writeHoldScript(dir: string, filename = 'hold.mjs'): string {
  const scriptPath = join(dir, filename);
  writeFileSync(
    scriptPath,
    [
      "import { writeFileSync } from 'node:fs';",
      'const pidFile = process.argv[2];',
      "if (pidFile) writeFileSync(pidFile, String(process.pid), 'utf8');",
      'setInterval(() => {}, 10_000);',
    ].join('\n'),
    'utf8',
  );
  return scriptPath;
}

function writeStdioMcpScript(dir: string, filename = 'mcp-probe.mjs'): string {
  const scriptPath = join(dir, filename);
  writeFileSync(
    scriptPath,
    [
      "import { writeFileSync } from 'node:fs';",
      "import { createInterface } from 'node:readline';",
      'const pidFile = process.argv[2];',
      'const rl = createInterface({ input: process.stdin });',
      "rl.on('line', (line) => {",
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      "  if (msg.method === 'initialize') {",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }) + '\\n');",
      "  } else if (msg.method === 'tools/call') {",
      "    if (pidFile) writeFileSync(pidFile, String(process.pid), 'utf8');",
      '    const payload = { pid: process.pid };',
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } }) + '\\n');",
      '  }',
      '});',
      'setInterval(() => {}, 10_000);',
    ].join('\n'),
    'utf8',
  );
  return scriptPath;
}

async function waitForPidFile(pidFile: string, timeoutMs = 5_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(pidFile)) {
      const raw = readFileSync(pidFile, 'utf8').trim();
      const pid = Number(raw);
      if (Number.isInteger(pid) && pid > 0) return pid;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for PID file ${pidFile}`);
}

function createToolCallingAcp(
  dataDir: string,
  toolCalls: Array<{ id: string; name: string; input: Record<string, unknown> }>,
): OsmatAcpServer {
  let turn = 0;
  return new OsmatAcpServer(DEFAULT_DIY_PROFILE, {
    dataDir,
    streamTurn: async () => {
      turn += 1;
      if (turn === 1) {
        return {
          ok: true,
          protocolUsed: 'openai-responses',
          stopReason: 'tool_use',
          text: '',
          thinking: '',
          toolCalls,
          resolvedModel: 'anthropic/claude-opus-4-6',
          resolvedProvider: 'anthropic',
          ttftMs: 1,
          usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }
      return {
        ok: true,
        protocolUsed: 'openai-responses',
        stopReason: 'end_turn',
        text: 'done',
        thinking: '',
        toolCalls: [],
        resolvedModel: 'anthropic/claude-opus-4-6',
        resolvedProvider: 'anthropic',
        ttftMs: 1,
        usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    },
  });
}

async function runSinglePrompt(acp: OsmatAcpServer, cwd: string, prompt = 'run'): Promise<string[]> {
  const newRes = await acp.handleRpcLine(
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd } }),
  );
  const sid = (JSON.parse(newRes[0]!) as { result: { sessionId: string } }).result.sessionId;
  return acp.handleRpcLine(
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: sid, prompt } }),
  );
}

afterEach(async () => {
  await Promise.allSettled([stopAllBackgroundProcesses(), disposeLocalMcpPool()]);
  for (const pid of spawnedPids) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already dead */ }
  }
  spawnedPids.clear();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('OsmatAcpServer scoped background process and MCP pool disposal', () => {
  it('isolates disposal across sibling OsmatAcpServer instances and shared HTTP hub pools', async () => {
    const root = makeTempDir('osmat-acp-scoped-');
    const sharedHome = join(root, 'home-shared');
    const home1 = join(root, 'home-1');
    const home2 = join(root, 'home-2');
    const proj = join(root, 'proj');
    for (const d of [sharedHome, home1, home2, proj]) mkdirSync(d, { recursive: true });

    const holdScript = writeHoldScript(root);
    const mcpScript = writeStdioMcpScript(root);
    const sharedBgPidFile = join(root, 'shared-bg.pid');
    const sharedMcpPidFile = join(root, 'shared-mcp.pid');
    const acp1BgPidFile = join(root, 'acp1-bg.pid');
    const acp1McpPidFile = join(root, 'acp1-mcp.pid');
    const acp2BgPidFile = join(root, 'acp2-bg.pid');
    const acp2McpPidFile = join(root, 'acp2-mcp.pid');

    // 1) Simulate HTTP hub session owning a shared background task and shared MCP server
    const sharedBg = sharedBgProcessManager.startTask({
      workspaceRoot: proj,
      command: buildHoldCommand(holdScript, sharedBgPidFile),
      label: 'hub-shared-bg',
    });
    expect(sharedBg.ok).toBe(true);
    const sharedBgPid = await waitForPidFile(sharedBgPidFile);
    spawnedPids.add(sharedBgPid);
    if (sharedBg.task?.pid) spawnedPids.add(sharedBg.task.pid);

    writeFileSync(
      join(sharedHome, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          sharedSrv: { command: process.execPath, args: [mcpScript, sharedMcpPidFile] },
        },
      }),
      'utf8',
    );
    const [sharedSrv] = loadLocalMcpServers({ osmatHomeDir: sharedHome });
    const sharedMcpRes = await invokeLocalMcpServer(sharedSrv!, 'tools/call', { name: 'probe', arguments: {} });
    expect(sharedMcpRes.ok).toBe(true);
    const sharedMcpPid = await waitForPidFile(sharedMcpPidFile);
    spawnedPids.add(sharedMcpPid);
    expect(getLocalMcpPoolStats().stdioCount).toBe(1);

    // 2) Disposing an idle OsmatAcpServer must leave shared hub resources untouched
    const idleAcp = new OsmatAcpServer(DEFAULT_DIY_PROFILE, { dataDir: home1 });
    await idleAcp.dispose();
    expect(isPidAlive(sharedBgPid)).toBe(true);
    expect(sharedBgProcessManager.listTasks(proj)[0]?.status).toBe('running');
    expect(isPidAlive(sharedMcpPid)).toBe(true);
    expect(getLocalMcpPoolStats().stdioCount).toBe(1);

    // 3) Launch two active OsmatAcpServer instances with distinct bg tasks and MCP servers
    writeFileSync(
      join(home1, 'mcp.json'),
      JSON.stringify({ mcpServers: { srv1: { command: process.execPath, args: [mcpScript, acp1McpPidFile] } } }),
      'utf8',
    );
    writeFileSync(
      join(home2, 'mcp.json'),
      JSON.stringify({ mcpServers: { srv2: { command: process.execPath, args: [mcpScript, acp2McpPidFile] } } }),
      'utf8',
    );

    const acp1 = createToolCallingAcp(home1, [
      { id: 'bg1', name: 'bg_process', input: { action: 'start', command: buildHoldCommand(holdScript, acp1BgPidFile), label: 'acp1-bg' } },
      { id: 'mcp1', name: 'local_mcp', input: { server: 'srv1', action: 'call_tool', tool: 'probe', arguments: {} } },
    ]);
    const acp2 = createToolCallingAcp(home2, [
      { id: 'bg2', name: 'bg_process', input: { action: 'start', command: buildHoldCommand(holdScript, acp2BgPidFile), label: 'acp2-bg' } },
      { id: 'mcp2', name: 'local_mcp', input: { server: 'srv2', action: 'call_tool', tool: 'probe', arguments: {} } },
    ]);

    await runSinglePrompt(acp1, proj);
    await runSinglePrompt(acp2, proj);
    const [acp1BgPid, acp1McpPid, acp2BgPid, acp2McpPid] = await Promise.all([
      waitForPidFile(acp1BgPidFile),
      waitForPidFile(acp1McpPidFile),
      waitForPidFile(acp2BgPidFile),
      waitForPidFile(acp2McpPidFile),
    ]);
    for (const pid of [acp1BgPid, acp1McpPid, acp2BgPid, acp2McpPid]) {
      spawnedPids.add(pid);
      expect(isPidAlive(pid)).toBe(true);
    }
    expect(getLocalMcpPoolStats().stdioCount).toBe(3);

    // 4) Disposing acp1 stops only acp1's resources; sibling acp2 and shared hub stay alive
    await acp1.dispose();
    assertPidExited(acp1BgPid);
    assertPidExited(acp1McpPid);
    expect(isPidAlive(acp2BgPid)).toBe(true);
    expect(isPidAlive(acp2McpPid)).toBe(true);
    expect(isPidAlive(sharedBgPid)).toBe(true);
    expect(sharedBgProcessManager.listTasks(proj)[0]?.status).toBe('running');
    expect(isPidAlive(sharedMcpPid)).toBe(true);
    expect(getLocalMcpPoolStats().stdioCount).toBe(2);

    // 5) Disposing acp2 stops acp2's resources; shared hub still stays alive
    await acp2.dispose();
    assertPidExited(acp2BgPid);
    assertPidExited(acp2McpPid);
    expect(isPidAlive(sharedBgPid)).toBe(true);
    expect(sharedBgProcessManager.listTasks(proj)[0]?.status).toBe('running');
    expect(isPidAlive(sharedMcpPid)).toBe(true);
    expect(getLocalMcpPoolStats().stdioCount).toBe(1);
  });

  it('keeps a shared stdio MCP server alive until the last referencing OsmatAcpServer disposes', async () => {
    const root = makeTempDir('osmat-acp-shared-mcp-');
    const sharedHome = join(root, 'home');
    const proj = join(root, 'proj');
    mkdirSync(sharedHome, { recursive: true });
    mkdirSync(proj, { recursive: true });

    const mcpScript = writeStdioMcpScript(root);
    const sharedPidFile = join(root, 'shared-mcp.pid');
    writeFileSync(
      join(sharedHome, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          sharedStdio: { command: process.execPath, args: [mcpScript, sharedPidFile] },
        },
      }),
      'utf8',
    );

    const acp1 = createToolCallingAcp(sharedHome, [
      { id: 'c1', name: 'local_mcp', input: { server: 'sharedStdio', action: 'call_tool', tool: 'probe', arguments: {} } },
    ]);
    const acp2 = createToolCallingAcp(sharedHome, [
      { id: 'c2', name: 'local_mcp', input: { server: 'sharedStdio', action: 'call_tool', tool: 'probe', arguments: {} } },
    ]);

    await runSinglePrompt(acp1, proj);
    const sharedPid = await waitForPidFile(sharedPidFile);
    spawnedPids.add(sharedPid);
    await runSinglePrompt(acp2, proj);

    // Warm connection sharing: both instances share a single pooled stdio child process
    expect(Number(readFileSync(sharedPidFile, 'utf8').trim())).toBe(sharedPid);
    expect(getLocalMcpPoolStats().stdioCount).toBe(1);
    expect(isPidAlive(sharedPid)).toBe(true);

    // Disposing the first instance releases only its owner reference; shared server stays alive
    await acp1.dispose();
    expect(getLocalMcpPoolStats().stdioCount).toBe(1);
    expect(isPidAlive(sharedPid)).toBe(true);

    // Disposing the last referencing instance evicts and terminates the shared server
    await acp2.dispose();
    assertPidExited(sharedPid);
    expect(getLocalMcpPoolStats().stdioCount).toBe(0);
  });

  it('rejects post-dispose RPCs fast without touching closed sessionStore and cancels queued prompts without spawning tools', async () => {
    const root = makeTempDir('osmat-acp-post-dispose-');
    const dataDir = join(root, 'data');
    const proj = join(root, 'proj');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(proj, { recursive: true });

    let streamTurnCalls = 0;
    let markFirstTurnStarted!: () => void;
    const firstTurnStarted = new Promise<void>((r) => { markFirstTurnStarted = r; });

    const acp = new OsmatAcpServer(DEFAULT_DIY_PROFILE, {
      dataDir,
      streamTurn: async (req) => {
        streamTurnCalls += 1;
        if (streamTurnCalls === 1) {
          markFirstTurnStarted();
          await new Promise<void>((resolve) => {
            if (req.signal?.aborted) { resolve(); return; }
            req.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          return {
            ok: false,
            protocolUsed: 'openai-responses',
            stopReason: 'cancelled',
            text: '',
            thinking: '',
            toolCalls: [],
            errorMessage: 'aborted',
            resolvedModel: 'anthropic/claude-opus-4-6',
            resolvedProvider: 'anthropic',
            ttftMs: 1,
            usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        }
        throw new Error('Queued prompt must not invoke streamTurn after dispose() starts');
      },
    });

    const [newRaw] = await acp.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: proj } }),
    );
    const sid = (JSON.parse(newRaw!) as { result: { sessionId: string } }).result.sessionId;

    // Queue two prompts on the same session: P1 starts running, P2 waits on sessionLocks.
    const p1Promise = acp.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: sid, prompt: 'first' } }),
    );
    const p2Promise = acp.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: sid, prompt: 'queued' } }),
    );
    await firstTurnStarted;

    // Start dispose() while P1 is active and P2 is queued.
    const disposePromise = acp.dispose();

    // Post-dispose requests with id fail fast with -32000; notifications emit nothing.
    const [postNewRaw] = await acp.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'session/new', params: { cwd: proj } }),
    );
    const [postLoadRaw] = await acp.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'session/load', params: { sessionId: sid } }),
    );
    const postNotifOut = await acp.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: sid } }),
    );
    expect(JSON.parse(postNewRaw!)).toMatchObject({ id: 4, error: { code: -32000 } });
    expect(JSON.parse(postLoadRaw!)).toMatchObject({ id: 5, error: { code: -32000 } });
    expect(postNotifOut).toEqual([]);

    const [p1Lines, p2Lines] = await Promise.all([p1Promise, p2Promise]);
    await disposePromise;

    const p2Reply = JSON.parse(p2Lines.at(-1)!) as { id: number; result?: { stopReason: string; sessionId: string } };
    expect(p2Reply).toMatchObject({ id: 3, result: { stopReason: 'cancelled', sessionId: sid } });
    expect(p1Lines.length).toBeGreaterThan(0);
    expect(streamTurnCalls).toBe(1);

    // After dispose() completes (SQLite store closed), RPCs still fail fast with -32000 rather than throwing SQLITE_MISUSE.
    const [afterCloseDiscover] = await acp.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'agenthub/discover', params: {} }),
    );
    const [afterClosePrompt] = await acp.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'session/prompt', params: { sessionId: sid, prompt: 'late' } }),
    );
    expect(JSON.parse(afterCloseDiscover!)).toMatchObject({ id: 6, error: { code: -32000 } });
    expect(JSON.parse(afterClosePrompt!)).toMatchObject({ id: 7, error: { code: -32000 } });
    expect(streamTurnCalls).toBe(1);
    expect(getLocalMcpPoolStats().stdioCount).toBe(0);
  });
});

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_DIY_PROFILE } from '@osmat/plugins';
import { OsmatAcpServer } from '../src/acp-server.js';
import { attachAcpStdioServer, type AcpStdioHandler } from '../src/acp-session-helpers.js';
import { stopAllBackgroundProcesses } from '../src/bg-process-manager.js';
import { disposeLocalMcpPool } from '../src/mcp-client.js';

const tempDirs: string[] = [];
const spawnedPids = new Set<number>();

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function buildHoldCommand(holdScript: string, pidFile: string): string {
  const base = `"${process.execPath}" "${holdScript}" "${pidFile}"`;
  // On Windows, bg-process-manager and interactive-terminal execute via powershell.exe -Command,
  // which requires the call operator (&) before a quoted executable path.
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

function writeStdioMcpScript(dir: string, filename = 'mcp-hold.mjs'): string {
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

interface ActiveAcpWorkload {
  acp: OsmatAcpServer;
  projDir: string;
  bgPidFile: string;
  mcpPidFile: string;
  shellPidFile: string;
  bgPid: number;
  mcpPid: number;
  shellPid: number;
  promptPromise?: Promise<string[]>;
  input?: PassThrough;
  output?: PassThrough;
}

async function startActiveAcpWorkload(mode: 'direct' | 'stdio'): Promise<ActiveAcpWorkload> {
  const root = makeTempDir('osmat-acp-shutdown-');
  const homeDir = join(root, 'home');
  const projDir = join(root, 'proj');
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(projDir, { recursive: true });

  const holdScript = writeHoldScript(root);
  const mcpScript = writeStdioMcpScript(root);
  const bgPidFile = join(root, 'bg.pid');
  const mcpPidFile = join(root, 'mcp.pid');
  const shellPidFile = join(root, 'shell.pid');

  // Configure a home stdio MCP server owned by this OsmatAcpServer instance.
  writeFileSync(
    join(homeDir, 'mcp.json'),
    JSON.stringify({
      mcpServers: {
        'acp-shutdown-mcp': {
          command: process.execPath,
          args: [mcpScript, mcpPidFile],
        },
      },
    }),
    'utf8',
  );

  // Launch bg_process, local_mcp, and blocking exec_shell through OsmatAcpServer session/prompt.
  let turnCount = 0;
  const acp = new OsmatAcpServer(DEFAULT_DIY_PROFILE, {
    dataDir: homeDir,
    streamTurn: async () => {
      turnCount += 1;
      if (turnCount === 1) {
        return {
          ok: true,
          protocolUsed: 'openai-responses',
          stopReason: 'tool_use',
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 'tc-bg-hold',
              name: 'bg_process',
              input: {
                action: 'start',
                command: buildHoldCommand(holdScript, bgPidFile),
                label: 'acp-shutdown-bg',
              },
            },
            {
              id: 'tc-mcp-hold',
              name: 'local_mcp',
              input: {
                server: 'acp-shutdown-mcp',
                action: 'call_tool',
                tool: 'probe',
                arguments: {},
              },
            },
          ],
          resolvedModel: 'anthropic/claude-opus-4-6',
          resolvedProvider: 'anthropic',
          ttftMs: 1,
          usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }
      if (turnCount === 2) {
        return {
          ok: true,
          protocolUsed: 'openai-responses',
          stopReason: 'tool_use',
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 'tc-shell-hold',
              name: 'exec_shell',
              input: {
                command: buildHoldCommand(holdScript, shellPidFile),
              },
            },
          ],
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

  if (mode === 'direct') {
    const newRes = await acp.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: projDir } }),
    );
    const sid = (JSON.parse(newRes[0]!) as { result: { sessionId: string } }).result.sessionId;
    const promptPromise = acp.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: sid, prompt: 'run workload' } }),
    );
    const [bgPid, mcpPid, shellPid] = await Promise.all([
      waitForPidFile(bgPidFile),
      waitForPidFile(mcpPidFile),
      waitForPidFile(shellPidFile),
    ]);
    spawnedPids.add(bgPid);
    spawnedPids.add(mcpPid);
    spawnedPids.add(shellPid);
    expect(isPidAlive(bgPid)).toBe(true);
    expect(isPidAlive(mcpPid)).toBe(true);
    expect(isPidAlive(shellPid)).toBe(true);
    return { acp, projDir, bgPidFile, mcpPidFile, shellPidFile, bgPid, mcpPid, shellPid, promptPromise };
  }

  const input = new PassThrough();
  const output = new PassThrough();
  return { acp, projDir, bgPidFile, mcpPidFile, shellPidFile, bgPid: 0, mcpPid: 0, shellPid: 0, input, output };
}

async function startStdioPromptWorkload(
  workload: ActiveAcpWorkload,
): Promise<{ bgPid: number; mcpPid: number; shellPid: number }> {
  const input = workload.input!;
  const output = workload.output!;
  const outChunks: string[] = [];
  output.on('data', (c: Buffer) => outChunks.push(c.toString('utf8')));
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: workload.projDir } })}\n`);
  const deadline = Date.now() + 5_000;
  let sid = '';
  while (Date.now() < deadline && !sid) {
    const firstLine = outChunks.join('').split('\n').find((l) => l.trim());
    if (firstLine) sid = (JSON.parse(firstLine) as { result?: { sessionId?: string } }).result?.sessionId ?? '';
    if (!sid) await new Promise((r) => setTimeout(r, 20));
  }
  expect(sid).toBeTruthy();
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: sid, prompt: 'run workload' } })}\n`);
  const [bgPid, mcpPid, shellPid] = await Promise.all([
    waitForPidFile(workload.bgPidFile),
    waitForPidFile(workload.mcpPidFile),
    waitForPidFile(workload.shellPidFile),
  ]);
  spawnedPids.add(bgPid);
  spawnedPids.add(mcpPid);
  spawnedPids.add(shellPid);
  return { bgPid, mcpPid, shellPid };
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

describe('ACP async disposal and bounded stdio shutdown', () => {
  it('OsmatAcpServer.dispose() is idempotent and awaits bg process, stdio MCP server, and active interactive shell termination', async () => {
    const workload = await startActiveAcpWorkload('direct');
    const p1 = workload.acp.dispose();
    const p2 = workload.acp.dispose();
    expect(p1).toBe(p2);
    await p1;
    await workload.promptPromise;

    assertPidExited(workload.bgPid);
    assertPidExited(workload.mcpPid);
    assertPidExited(workload.shellPid);
  });

  it('reaps bg process, stdio MCP server, and active interactive shell on stdin EOF', async () => {
    const workload = await startActiveAcpWorkload('stdio');
    const rl = attachAcpStdioServer(workload.acp, workload.input!, workload.output!);
    try {
      const { bgPid, mcpPid, shellPid } = await startStdioPromptWorkload(workload);
      expect(isPidAlive(bgPid)).toBe(true);
      expect(isPidAlive(mcpPid)).toBe(true);
      expect(isPidAlive(shellPid)).toBe(true);

      workload.input!.end();
      await expect.poll(() => isPidAlive(bgPid), { timeout: 4_000 }).toBe(false);
      await expect.poll(() => isPidAlive(mcpPid), { timeout: 4_000 }).toBe(false);
      await expect.poll(() => isPidAlive(shellPid), { timeout: 4_000 }).toBe(false);
      assertPidExited(bgPid);
      assertPidExited(mcpPid);
      assertPidExited(shellPid);
    } finally {
      rl.close();
    }
  });

  it.each([
    { signal: 'SIGTERM' as const, expectedCode: 143 },
    { signal: 'SIGINT' as const, expectedCode: 130 },
  ])('awaits full child-tree disposal before calling exit($expectedCode) on $signal', async ({ signal, expectedCode }) => {
    const workload = await startActiveAcpWorkload('stdio');
    const exitCodes: number[] = [];
    let exitedBeforeResolve: { bg: boolean; mcp: boolean; shell: boolean } | null = null;
    let resolveExit!: () => void;
    const exitCalled = new Promise<void>((r) => { resolveExit = r; });

    let bgPid = 0;
    let mcpPid = 0;
    let shellPid = 0;
    const rl = attachAcpStdioServer(workload.acp, workload.input!, workload.output!, {
      registerSignals: true,
      shutdownTimeoutMs: 3_000,
      exit: (code) => {
        exitCodes.push(code);
        exitedBeforeResolve = {
          bg: !isPidAlive(bgPid),
          mcp: !isPidAlive(mcpPid),
          shell: !isPidAlive(shellPid),
        };
        resolveExit();
      },
    });
    try {
      ({ bgPid, mcpPid, shellPid } = await startStdioPromptWorkload(workload));
      expect(isPidAlive(bgPid)).toBe(true);
      expect(isPidAlive(mcpPid)).toBe(true);
      expect(isPidAlive(shellPid)).toBe(true);

      process.emit(signal);
      await exitCalled;

      expect(exitCodes).toEqual([expectedCode]);
      expect(exitedBeforeResolve).toEqual({ bg: true, mcp: true, shell: true });
      assertPidExited(bgPid);
      assertPidExited(mcpPid);
      assertPidExited(shellPid);
    } finally {
      rl.close();
    }
  });

  it('runs dispose once and exits once when repeated signals or SIGTERM arrive during stdin EOF teardown', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let disposeCalls = 0;
    let releaseDispose!: () => void;
    const disposeGate = new Promise<void>((r) => { releaseDispose = r; });
    const exitCodes: number[] = [];
    let resolveExit!: () => void;
    const exitCalled = new Promise<void>((r) => { resolveExit = r; });

    const fakeAcp: AcpStdioHandler = {
      handleRpcLine: async () => [],
      abortAllActiveRuns: () => 0,
      dispose: () => {
        disposeCalls += 1;
        return disposeGate;
      },
    };

    const rl = attachAcpStdioServer(fakeAcp, input, output, {
      registerSignals: true,
      shutdownTimeoutMs: 3_000,
      exit: (code) => {
        exitCodes.push(code);
        resolveExit();
      },
    });
    try {
      input.end();
      await expect.poll(() => disposeCalls, { timeout: 1_000 }).toBe(1);

      // SIGTERM followed by duplicate SIGINT while stdin EOF disposal is still in flight
      process.emit('SIGTERM');
      process.emit('SIGINT');
      expect(disposeCalls).toBe(1);
      expect(exitCodes).toEqual([]);

      releaseDispose();
      await exitCalled;
      await new Promise((r) => setTimeout(r, 30));

      expect(disposeCalls).toBe(1);
      expect(exitCodes).toEqual([143]);
    } finally {
      rl.close();
    }
  });

  it('forces exit after shutdownTimeoutMs when dispose() stalls', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let disposeCalls = 0;
    let releaseStalledDispose!: () => void;
    const stalledDispose = new Promise<void>((r) => { releaseStalledDispose = r; });
    const exitCodes: number[] = [];
    let resolveExit!: () => void;
    const exitCalled = new Promise<void>((r) => { resolveExit = r; });

    const fakeAcp: AcpStdioHandler = {
      handleRpcLine: async () => [],
      abortAllActiveRuns: () => 0,
      dispose: () => {
        disposeCalls += 1;
        return stalledDispose;
      },
    };

    const rl = attachAcpStdioServer(fakeAcp, input, output, {
      registerSignals: true,
      shutdownTimeoutMs: 120,
      exit: (code) => {
        exitCodes.push(code);
        resolveExit();
      },
    });
    try {
      const startedAt = Date.now();
      process.emit('SIGTERM');
      await exitCalled;
      const elapsedMs = Date.now() - startedAt;

      expect(disposeCalls).toBe(1);
      expect(exitCodes).toEqual([143]);
      expect(elapsedMs).toBeGreaterThanOrEqual(80);
      expect(elapsedMs).toBeLessThan(1_500);

      // Resolving dispose after timeout must not invoke exit a second time
      releaseStalledDispose();
      await new Promise((r) => setTimeout(r, 30));
      expect(exitCodes).toEqual([143]);
    } finally {
      rl.close();
    }
  });

  // On Windows, process.kill(pid, 'SIGTERM') calls TerminateProcess and cannot be caught in JS.
  it.skipIf(process.platform === 'win32').each([
    { signal: 'SIGTERM' as const, expectedCode: 143 },
    { signal: 'SIGINT' as const, expectedCode: 130 },
  ])(
    'keeps the event loop alive until shutdownTimeoutMs and exits with $expectedCode on real $signal when dispose() hangs',
    async ({ signal, expectedCode }) => {
      const serverDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
      const moduleUrl = pathToFileURL(join(serverDir, 'dist/acp-session-helpers.js')).href;
      const root = makeTempDir('osmat-acp-real-signal-');
      const runnerScript = join(root, 'runner.mjs');
      writeFileSync(
        runnerScript,
        [
          `import { attachAcpStdioServer } from ${JSON.stringify(moduleUrl)};`,
          'attachAcpStdioServer(',
          '  {',
          '    handleRpcLine: async () => [],',
          '    abortAllActiveRuns: () => 0,',
          '    dispose: () => new Promise(() => {}),',
          '  },',
          '  process.stdin,',
          '  process.stdout,',
          '  { registerSignals: true, shutdownTimeoutMs: 250 },',
          ');',
          "process.stdout.write('READY\\n');",
        ].join('\n'),
        'utf8',
      );

      const child = spawn(process.execPath, [runnerScript], {
        cwd: serverDir,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      if (child.pid) spawnedPids.add(child.pid);

      await new Promise<void>((resolveReady, rejectReady) => {
        let out = '';
        let errOut = '';
        const readyTimer = setTimeout(() => {
          rejectReady(new Error(`Child did not become ready. stdout=${out} stderr=${errOut}`));
        }, 5_000);
        child.stdout.on('data', (chunk: Buffer) => {
          out += chunk.toString('utf8');
          if (out.includes('READY')) {
            clearTimeout(readyTimer);
            resolveReady();
          }
        });
        child.stderr.on('data', (chunk: Buffer) => {
          errOut += chunk.toString('utf8');
        });
        child.once('exit', (code, sig) => {
          clearTimeout(readyTimer);
          rejectReady(new Error(`Child exited before READY (code=${code}, signal=${sig}) stderr=${errOut}`));
        });
      });

      const startedAt = Date.now();
      const exitResult = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
        child.once('exit', (code, sig) => resolveExit({ code, signal: sig }));
        child.kill(signal);
      });
      const elapsedMs = Date.now() - startedAt;

      expect(exitResult).toEqual({ code: expectedCode, signal: null });
      expect(elapsedMs).toBeGreaterThanOrEqual(180);
      expect(elapsedMs).toBeLessThan(2_000);
    },
  );

  it.each(['EPIPE', 'ERR_STREAM_DESTROYED'] as const)(
    'handles output %s during active session/prompt without crashing, disposes once, suppresses writes, and reaps child processes',
    async (code) => {
      const workload = await startActiveAcpWorkload('stdio');
      let disposeCalls = 0;
      const origDispose = workload.acp.dispose.bind(workload.acp);
      workload.acp.dispose = () => {
        disposeCalls += 1;
        return origDispose();
      };

      const exitCodes: number[] = [];
      let exitedBeforeResolve: { bg: boolean; mcp: boolean; shell: boolean } | null = null;
      let resolveExit!: () => void;
      const exitCalled = new Promise<void>((r) => { resolveExit = r; });

      let bgPid = 0;
      let mcpPid = 0;
      let shellPid = 0;
      const rl = attachAcpStdioServer(workload.acp, workload.input!, workload.output!, {
        registerSignals: true,
        shutdownTimeoutMs: 3_000,
        exit: (exitCode) => {
          exitCodes.push(exitCode);
          exitedBeforeResolve = {
            bg: !isPidAlive(bgPid),
            mcp: !isPidAlive(mcpPid),
            shell: !isPidAlive(shellPid),
          };
          resolveExit();
        },
      });
      try {
        ({ bgPid, mcpPid, shellPid } = await startStdioPromptWorkload(workload));
        expect(isPidAlive(bgPid)).toBe(true);
        expect(isPidAlive(mcpPid)).toBe(true);
        expect(isPidAlive(shellPid)).toBe(true);

        let writesAfterError = 0;
        let errorEmitted = false;
        const origWrite = workload.output!.write.bind(workload.output!);
        workload.output!.write = ((...args: Parameters<typeof origWrite>) => {
          if (errorEmitted) writesAfterError += 1;
          return origWrite(...args);
        }) as typeof origWrite;

        const streamErr = Object.assign(new Error(`write ${code}`), { code });
        errorEmitted = true;
        workload.output!.emit('error', streamErr);
        workload.output!.emit('error', streamErr);
        await exitCalled;
        await new Promise((r) => setTimeout(r, 30));

        expect(disposeCalls).toBe(1);
        expect(exitCodes).toEqual([0]);
        expect(writesAfterError).toBe(0);
        expect(exitedBeforeResolve).toEqual({ bg: true, mcp: true, shell: true });
        assertPidExited(bgPid);
        assertPidExited(mcpPid);
        assertPidExited(shellPid);
        expect(workload.output!.listenerCount('error')).toBe(0);
        expect(workload.input!.listenerCount('error')).toBe(0);
      } finally {
        rl.close();
      }
    },
  );

  it('turns subsequent writeLine calls into no-ops on stream error or sync write throw and detaches listeners after dispose', async () => {
    // 1) Async output error keeps error listener attached during in-flight dispose, suppresses writes, then detaches.
    const input = new PassThrough();
    const output = new PassThrough();
    let writeCount = 0;
    const origWrite = output.write.bind(output);
    output.write = ((...args: Parameters<typeof origWrite>) => {
      writeCount += 1;
      return origWrite(...args);
    }) as typeof output.write;

    let capturedEmit: ((line: string) => void) | undefined;
    let disposeCalls = 0;
    let releaseDispose!: () => void;
    const disposeGate = new Promise<void>((r) => { releaseDispose = r; });

    const rl = attachAcpStdioServer(
      {
        handleRpcLine: async (_line, onEmit) => {
          capturedEmit = onEmit;
          onEmit?.('{"jsonrpc":"2.0","id":1,"result":{}}');
          return [];
        },
        abortAllActiveRuns: () => 0,
        dispose: () => {
          disposeCalls += 1;
          return disposeGate;
        },
      },
      input,
      output,
    );
    try {
      input.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
      await expect.poll(() => capturedEmit !== undefined, { timeout: 1_000 }).toBe(true);
      expect(writeCount).toBe(1);

      const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
      output.emit('error', epipe);
      expect(disposeCalls).toBe(1);
      // Error listener remains attached until dispose completes so late EPIPE events do not crash Node.
      expect(output.listenerCount('error')).toBe(1);
      output.emit('error', epipe);
      capturedEmit!('{"jsonrpc":"2.0","method":"after-epipe"}');
      expect(writeCount).toBe(1);
      expect(disposeCalls).toBe(1);

      releaseDispose();
      await expect.poll(() => output.listenerCount('error'), { timeout: 1_000 }).toBe(0);
      expect(input.listenerCount('error')).toBe(0);
    } finally {
      rl.close();
    }

    // 2) Synchronous output.write throw is caught, triggers dispose once, and suppresses further writes.
    const input2 = new PassThrough();
    const output2 = new PassThrough();
    let syncWriteAttempts = 0;
    output2.write = (() => {
      syncWriteAttempts += 1;
      throw Object.assign(new Error('Cannot call write after a stream was destroyed'), {
        code: 'ERR_STREAM_DESTROYED',
      });
    }) as typeof output2.write;

    let capturedEmit2: ((line: string) => void) | undefined;
    let disposeCalls2 = 0;
    const rl2 = attachAcpStdioServer(
      {
        handleRpcLine: async (_line, onEmit) => {
          capturedEmit2 = onEmit;
          onEmit?.('{"jsonrpc":"2.0","id":2,"result":{}}');
          return [];
        },
        abortAllActiveRuns: () => 0,
        dispose: async () => {
          disposeCalls2 += 1;
        },
      },
      input2,
      output2,
    );
    try {
      input2.write('{"jsonrpc":"2.0","id":2,"method":"ping"}\n');
      await expect.poll(() => disposeCalls2, { timeout: 1_000 }).toBe(1);
      expect(syncWriteAttempts).toBe(1);
      capturedEmit2!('{"jsonrpc":"2.0","method":"after-sync-throw"}');
      expect(syncWriteAttempts).toBe(1);
      expect(disposeCalls2).toBe(1);
      await expect.poll(() => output2.listenerCount('error'), { timeout: 1_000 }).toBe(0);
      expect(input2.listenerCount('error')).toBe(0);
    } finally {
      rl2.close();
    }
  });
});

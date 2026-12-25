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
import { sharedBgProcessManager, stopAllBackgroundProcesses } from '../src/bg-process-manager.js';
import { disposeLocalMcpPool, invokeLocalMcpServer, type LocalMcpServerConfig } from '../src/mcp-client.js';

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
      "import { createInterface } from 'node:readline';",
      'const rl = createInterface({ input: process.stdin });',
      "rl.on('line', (line) => {",
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      "  if (msg.method === 'initialize') {",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }) + '\\n');",
      "  } else if (msg.method === 'tools/call') {",
      "    const payload = { pid: process.pid };",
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
  const shellPidFile = join(root, 'shell.pid');

  // 1) Start a real background task in sharedBgProcessManager
  const bgRes = sharedBgProcessManager.startTask({
    workspaceRoot: projDir,
    command: buildHoldCommand(holdScript, bgPidFile),
    label: 'acp-shutdown-bg',
  });
  expect(bgRes.ok).toBe(true);
  const bgPid = await waitForPidFile(bgPidFile);
  spawnedPids.add(bgPid);
  if (bgRes.task?.pid) spawnedPids.add(bgRes.task.pid);

  // 2) Warm a real pooled stdio MCP server
  const mcpCfg: LocalMcpServerConfig = {
    name: 'acp-shutdown-mcp',
    transport: 'stdio',
    command: process.execPath,
    args: [mcpScript],
  };
  const mcpRes = await invokeLocalMcpServer(mcpCfg, 'tools/call', { name: 'probe', arguments: {} });
  expect(mcpRes.ok).toBe(true);
  const mcpText = (mcpRes.result as { content?: { text?: string }[] } | undefined)?.content?.[0]?.text ?? '{}';
  const mcpPid = (JSON.parse(mcpText) as { pid: number }).pid;
  expect(mcpPid).toBeGreaterThan(0);
  spawnedPids.add(mcpPid);

  // 3) Launch an active shell via OsmatAcpServer session/prompt -> exec_shell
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
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: sid, prompt: 'run shell' } }),
    );
    const shellPid = await waitForPidFile(shellPidFile);
    spawnedPids.add(shellPid);
    expect(isPidAlive(bgPid)).toBe(true);
    expect(isPidAlive(mcpPid)).toBe(true);
    expect(isPidAlive(shellPid)).toBe(true);
    return { acp, projDir, bgPid, mcpPid, shellPid, promptPromise };
  }

  const input = new PassThrough();
  const output = new PassThrough();
  return { acp, projDir, bgPid, mcpPid, shellPid: 0, input, output };
}

async function startStdioPromptShell(
  input: PassThrough,
  output: PassThrough,
  projDir: string,
  shellPidFile: string,
): Promise<number> {
  const outChunks: string[] = [];
  output.on('data', (c: Buffer) => outChunks.push(c.toString('utf8')));
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: projDir } })}\n`);
  const deadline = Date.now() + 5_000;
  let sid = '';
  while (Date.now() < deadline && !sid) {
    const firstLine = outChunks.join('').split('\n').find((l) => l.trim());
    if (firstLine) sid = (JSON.parse(firstLine) as { result?: { sessionId?: string } }).result?.sessionId ?? '';
    if (!sid) await new Promise((r) => setTimeout(r, 20));
  }
  expect(sid).toBeTruthy();
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: sid, prompt: 'run shell' } })}\n`);
  const shellPid = await waitForPidFile(shellPidFile);
  spawnedPids.add(shellPid);
  return shellPid;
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
    const shellPidFile = join(workload.projDir, '..', 'shell.pid');
    const rl = attachAcpStdioServer(workload.acp, workload.input!, workload.output!);
    try {
      const shellPid = await startStdioPromptShell(workload.input!, workload.output!, workload.projDir, shellPidFile);
      expect(isPidAlive(workload.bgPid)).toBe(true);
      expect(isPidAlive(workload.mcpPid)).toBe(true);
      expect(isPidAlive(shellPid)).toBe(true);

      workload.input!.end();
      await expect.poll(() => isPidAlive(workload.bgPid), { timeout: 4_000 }).toBe(false);
      await expect.poll(() => isPidAlive(workload.mcpPid), { timeout: 4_000 }).toBe(false);
      await expect.poll(() => isPidAlive(shellPid), { timeout: 4_000 }).toBe(false);
      assertPidExited(workload.bgPid);
      assertPidExited(workload.mcpPid);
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
    const shellPidFile = join(workload.projDir, '..', 'shell.pid');
    const exitCodes: number[] = [];
    let exitedBeforeResolve: { bg: boolean; mcp: boolean; shell: boolean } | null = null;
    let resolveExit!: () => void;
    const exitCalled = new Promise<void>((r) => { resolveExit = r; });

    let shellPid = 0;
    const rl = attachAcpStdioServer(workload.acp, workload.input!, workload.output!, {
      registerSignals: true,
      shutdownTimeoutMs: 3_000,
      exit: (code) => {
        exitCodes.push(code);
        exitedBeforeResolve = {
          bg: !isPidAlive(workload.bgPid),
          mcp: !isPidAlive(workload.mcpPid),
          shell: !isPidAlive(shellPid),
        };
        resolveExit();
      },
    });
    try {
      shellPid = await startStdioPromptShell(workload.input!, workload.output!, workload.projDir, shellPidFile);
      expect(isPidAlive(workload.bgPid)).toBe(true);
      expect(isPidAlive(workload.mcpPid)).toBe(true);
      expect(isPidAlive(shellPid)).toBe(true);

      process.emit(signal);
      await exitCalled;

      expect(exitCodes).toEqual([expectedCode]);
      expect(exitedBeforeResolve).toEqual({ bg: true, mcp: true, shell: true });
      assertPidExited(workload.bgPid);
      assertPidExited(workload.mcpPid);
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
      const root = makeTempDir('osmat-acp-real-signal-');
      const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
      const helpersUrl = pathToFileURL(resolve(repoRoot, 'apps/server/src/acp-session-helpers.ts')).href;
      const aliases: Record<string, string> = {
        '@osmat/protocol': pathToFileURL(resolve(repoRoot, 'packages/protocol/src/index.ts')).href,
        '@osmat/harness/prefix-hash': pathToFileURL(resolve(repoRoot, 'packages/harness/src/prefix-hash.ts')).href,
        '@osmat/harness/unified-diff': pathToFileURL(resolve(repoRoot, 'packages/harness/src/unified-diff.ts')).href,
        '@osmat/harness': pathToFileURL(resolve(repoRoot, 'packages/harness/src/index.ts')).href,
        '@osmat/mobile-bridge': pathToFileURL(resolve(repoRoot, 'packages/mobile-bridge/src/index.ts')).href,
        '@osmat/plugins': pathToFileURL(resolve(repoRoot, 'packages/plugins/src/index.ts')).href,
      };
      const loaderScript = join(root, 'ts-loader.mjs');
      writeFileSync(
        loaderScript,
        [
          "import { existsSync, readFileSync } from 'node:fs';",
          "import { stripTypeScriptTypes } from 'node:module';",
          "import { dirname, resolve as resolvePath } from 'node:path';",
          "import { fileURLToPath, pathToFileURL } from 'node:url';",
          `const ALIASES = ${JSON.stringify(aliases)};`,
          'export async function resolve(specifier, context, nextResolve) {',
          '  if (Object.hasOwn(ALIASES, specifier)) return { url: ALIASES[specifier], shortCircuit: true };',
          "  if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL?.startsWith('file:')) {",
          "    const candidate = resolvePath(dirname(fileURLToPath(context.parentURL)), specifier.replace(/\\.js$/, '.ts'));",
          '    if (existsSync(candidate)) return { url: pathToFileURL(candidate).href, shortCircuit: true };',
          '  }',
          '  return nextResolve(specifier, context);',
          '}',
          'export async function load(url, context, nextLoad) {',
          "  if (url.startsWith('file:') && url.endsWith('.ts')) {",
          "    const source = readFileSync(fileURLToPath(url), 'utf8');",
          "    const outputText = stripTypeScriptTypes(source, { mode: 'transform' });",
          "    return { format: 'module', source: outputText, shortCircuit: true };",
          '  }',
          '  return nextLoad(url, context);',
          '}',
        ].join('\n'),
        'utf8',
      );
      const registerScript = join(root, 'register.mjs');
      writeFileSync(
        registerScript,
        `import { register } from 'node:module';\nregister(${JSON.stringify(pathToFileURL(loaderScript).href)});\n`,
        'utf8',
      );

      const runnerScript = join(root, 'runner.mjs');
      writeFileSync(
        runnerScript,
        [
          `import { attachAcpStdioServer } from ${JSON.stringify(helpersUrl)};`,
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

      const child = spawn(process.execPath, ['--import', pathToFileURL(registerScript).href, runnerScript], {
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
});

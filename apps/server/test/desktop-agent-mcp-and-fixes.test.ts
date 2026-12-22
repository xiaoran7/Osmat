import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, describe, expect, it } from 'vitest';
import type { HarnessDecision, ModelDescriptor, WireTurnRequest, WireTurnResult } from '@osmat/protocol';
import {
  resolvePermissionPolicy,
  runAdaptiveAgentLoop,
  runCompressionCommitFence,
} from '@osmat/harness';
import { DEFAULT_DIY_PROFILE } from '@osmat/plugins';
import { createHardwareApprovalRequest } from '@osmat/mobile-bridge';
import { OsmatAcpServer } from '../src/acp-server.js';
import { BackgroundProcessManager, buildBgProcessToolsRuntime } from '../src/bg-process-manager.js';
import { DesktopNativeBridge } from '../src/desktop-bridge.js';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { buildLocalMcpToolsRuntime, loadLocalMcpServers } from '../src/mcp-client.js';
import { buildOsmatAcpBridgeScript, writeLocalHubRuntimeFile } from '../src/osmat-acp-plugin-bridge.js';
import { createServerHostToolHandlers } from '../src/production-executors.js';
import { executeSafeWebSearch } from '../src/ssrf-fetch.js';
import { NodeWorkspaceOperations } from '../src/workspace-ops.js';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  delete process.env.OSMAT_SEARXNG_URL;
  delete process.env.BRAVE_SEARCH_API_KEY;
  delete process.env.TAVILY_API_KEY;
});

function buildTinyBmpBuffer(width: number, height: number): Buffer {
  const stride = (width * 3 + 3) & ~3;
  const pixelBytes = stride * height;
  const buf = Buffer.alloc(54 + pixelBytes);
  buf[0] = 0x42;
  buf[1] = 0x4d;
  buf.writeUInt32LE(54 + pixelBytes, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  return buf;
}

const TEST_MODEL: ModelDescriptor = {
  id: 'gpt-5.4',
  provider: 'openai',
  wireProtocol: 'openai-responses',
  tier: 'frontier',
  tierScore: 95,
  contextWindow: 200_000,
  maxOutputTokens: 16_384,
  reasoning: true,
  reasoningEfforts: ['low', 'medium', 'high'],
  modalities: { input: ['text', 'image'], output: ['text'] },
  costPer1MInput: 2,
  costPer1MOutput: 8,
};

describe('Desktop Agent Audit Fixes, Local MCP Client & Multi-Provider Web Search', () => {
  it('invokes a real stdio MCP server and Streamable HTTP MCP server via local_mcp', async () => {
    const dir = makeTempDir('osmat-mcp-');
    const serverScript = join(dir, 'mock-mcp.mjs');
    writeFileSync(
      serverScript,
      [
        "import { createInterface } from 'node:readline';",
        'const rl = createInterface({ input: process.stdin });',
        "rl.on('line', (line) => {",
        '  const msg = JSON.parse(line);',
        "  if (msg.method === 'initialize') {",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }) + '\\n');",
        "  } else if (msg.method === 'tools/list') {",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo_sum', description: 'Add two numbers' }] } }) + '\\n');",
        "  } else if (msg.method === 'tools/call') {",
        '    const a = Number(msg.params?.arguments?.a ?? 0);',
        '    const b = Number(msg.params?.arguments?.b ?? 0);',
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `sum=${a + b}` }] } }) + '\\n');",
        '  }',
        '});',
      ].join('\n'),
      'utf8',
    );
    const cfgPath = join(dir, 'mcp.json');
    writeFileSync(
      cfgPath,
      JSON.stringify({
        mcpServers: {
          localMath: { command: process.execPath, args: [serverScript] },
          httpDocs: { url: 'https://mcp.example.test/rpc' },
        },
      }),
      'utf8',
    );

    const servers = loadLocalMcpServers(cfgPath);
    expect(servers.map((s) => `${s.name}:${s.transport}`)).toEqual(['localMath:stdio', 'httpDocs:http']);

    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string };
      if (body.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-http-1' },
        });
      }
      return new Response(
        `data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'http-doc-ok' }] } })}\n\n`,
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    };

    const runtime = buildLocalMcpToolsRuntime({ configPath: cfgPath, fetchImpl: mockFetch });
    expect(runtime).not.toBeNull();
    expect(runtime!.tools[0]?.name).toBe('local_mcp');

    const listed = await runtime!.execute({ name: 'local_mcp', input: { server: 'localMath', action: 'list_tools' } });
    expect(listed?.ok).toBe(true);
    expect(listed?.content).toContain('echo_sum');

    const called = await runtime!.execute({ name: 'local_mcp', input: { server: 'localMath', action: 'call_tool', tool: 'echo_sum', arguments: { a: 19, b: 23 } } });
    expect(called?.ok).toBe(true);
    expect(called?.content).toContain('sum=42');

    const httpRes = await runtime!.execute({ name: 'local_mcp', input: { server: 'httpDocs', action: 'call_tool', tool: 'lookup' } });
    expect(httpRes?.ok).toBe(true);
    expect(httpRes?.content).toContain('http-doc-ok');
  });

  it('uses configured SearXNG/Brave search providers before DuckDuckGo fallback', async () => {
    process.env.OSMAT_SEARXNG_URL = 'https://search.example.test';
    const seenUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      seenUrls.push(String(input));
      return new Response(
        JSON.stringify({ results: [{ title: 'Osmat Docs', url: 'https://docs.example.test', content: 'Adaptive Agent' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };
    const res = await executeSafeWebSearch({ query: 'osmat', maxResults: 3, fetchImpl: mockFetch });
    expect(res.ok).toBe(true);
    expect(res.results[0]?.title).toBe('Osmat Docs');
    expect(seenUrls[0]).toContain('https://search.example.test/search');
  });

  it('returns scaleFactor, image dimensions, and windowRect metadata on desktop capture_window', async () => {
    const dir = makeTempDir('osmat-cap-');
    const ws = new NodeWorkspaceOperations(dir);
    const fakeBridge = {
      listWindows: async () => ({
        ok: true,
        windows: [{ hwnd: 4242, title: 'Editor', rect: { left: 100, top: 200, right: 2660, bottom: 1640 } }],
      }),
      captureWindow: async (hwnd: number, outputPath: string) => {
        writeFileSync(outputPath, buildTinyBmpBuffer(2560, 1440));
        return { ok: true, hwnd, width: 2560, height: 1440, bytesWritten: 54, outputPath, foregroundUnchanged: true };
      },
    };
    const handlers = createServerHostToolHandlers({
      workspace: ws,
      desktopBridge: fakeBridge as never,
    });
    const out = (await handlers.desktopInspect!({ action: 'capture_window', hwnd: '4242' })) as Record<string, unknown>;
    expect(out.ok).toBe(true);
    expect(out.sourceWidth).toBe(2560);
    expect(out.sourceHeight).toBe(1440);
    expect(out.scaleFactor).toBe(2);
    expect(out.imageWidth).toBe(1280);
    expect(out.imageHeight).toBe(720);
    expect(out.windowRect).toEqual({ left: 100, top: 200, right: 2660, bottom: 1640 });
    expect(String(out.coordinateHint)).toContain('100 + imgX * 2');
  });

  it('enforces resolvedMode strict policy, unique approvalId nonces, parallel readonly subagents, and unedited false test-claim guard', async () => {
    const decisionOmo: HarnessDecision = {
      requestedMode: 'auto',
      resolvedMode: 'omo-guarded',
      executionPlane: 'desktop-host',
      recommendedEffort: 'medium',
      enabledGuards: ['claim-receipt-verifier'],
      hashlineEnabled: true,
      selfCompactionEnabled: false,
      activeTools: [],
      deferredTools: [],
      rationale: 'test',
    };
    expect(resolvePermissionPolicy(undefined, decisionOmo)).toBe('auto');
    expect(resolvePermissionPolicy(undefined, { ...decisionOmo, requestedMode: 'omo-guarded' })).toBe('strict');

    const a1 = createHardwareApprovalRequest({ runId: 'r1', action: 'exec_shell', detail: 'rm -rf', risk: 'critical', signer: 'Desktop_Owner_Confirm', nonce: 'tc1:1' });
    const a2 = createHardwareApprovalRequest({ runId: 'r1', action: 'exec_shell', detail: 'rm -rf', risk: 'critical', signer: 'Desktop_Owner_Confirm', nonce: 'tc2:2' });
    expect(a1.signer).toBe('Desktop_Owner_Confirm');
    expect(a1.approvalId).not.toBe(a2.approvalId);

    const dir = makeTempDir('osmat-loop-');
    const ws = new NodeWorkspaceOperations(dir);
    let subInFlight = 0;
    let maxSubConcurrency = 0;
    let parentTurn = 0;
    const streamTurn = async (req: WireTurnRequest): Promise<WireTurnResult> => {
      if (req.sessionId.includes('-sub-')) {
        subInFlight += 1;
        maxSubConcurrency = Math.max(maxSubConcurrency, subInFlight);
        await new Promise((r) => setTimeout(r, 40));
        subInFlight -= 1;
        return {
          ok: true, protocolUsed: 'openai-responses', stopReason: 'stop', text: 'sub done', thinking: '',
          toolCalls: [], resolvedModel: TEST_MODEL.id, resolvedProvider: 'openai', ttftMs: 1,
          usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }
      parentTurn += 1;
      if (parentTurn === 1) {
        return {
          ok: true, protocolUsed: 'openai-responses', stopReason: 'tool_use', text: '', thinking: '',
          toolCalls: [
            { id: 's1', name: 'delegate_subagent', input: { role: 'A', task: 'check A', readonly: true } },
            { id: 's2', name: 'delegate_subagent', input: { role: 'B', task: 'check B', readonly: true } },
          ],
          resolvedModel: TEST_MODEL.id, resolvedProvider: 'openai', ttftMs: 1,
          usage: { inputTokens: 20, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }
      if (parentTurn === 2) {
        return {
          ok: true, protocolUsed: 'openai-responses', stopReason: 'stop',
          text: 'All tests passed successfully!',
          thinking: '', toolCalls: [], resolvedModel: TEST_MODEL.id, resolvedProvider: 'openai', ttftMs: 1,
          usage: { inputTokens: 20, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }
      return {
        ok: true, protocolUsed: 'openai-responses', stopReason: 'stop',
        text: 'Completed read-only audit without running tests.',
        thinking: '', toolCalls: [], resolvedModel: TEST_MODEL.id, resolvedProvider: 'openai', ttftMs: 1,
        usage: { inputTokens: 20, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };

    const res = await runAdaptiveAgentLoop({
      prompt: 'Audit two modules in parallel',
      sessionId: 'sess-par-1',
      model: TEST_MODEL,
      decision: decisionOmo,
      diy: DEFAULT_DIY_PROFILE,
      streamTurn,
      workspace: ws,
      maxTurns: 4,
    });
    expect(res.ok).toBe(true);
    expect(maxSubConcurrency).toBe(2);
    expect(res.guardsTriggered).toContain('claim-receipt-verifier');
  });

  it('manages background shell tasks (start/logs/stdin/stop), prunes active messages aggressively, and wires scroll/drag desktop_act', async () => {
    const dir = makeTempDir('osmat-bg-');
    const mgr = new BackgroundProcessManager();
    const runtime = buildBgProcessToolsRuntime({ workspaceRoot: dir, manager: mgr });
    try {
      const blocked = await runtime.execute({ name: 'bg_process', input: { action: 'start', command: 'rm -rf /' } });
      expect(blocked?.ok).toBe(false);

      const started = await runtime.execute({
        name: 'bg_process',
        input: { action: 'start', label: 'echo-worker', command: `${process.execPath} -e "console.log('BG_READY'); process.stdin.on('data', d => console.log('ECHO:' + d.toString().trim())); setTimeout(() => {}, 15000);"` },
      });
      expect(started?.ok).toBe(true);
      const taskId = (JSON.parse(started!.content) as { task: { taskId: string } }).task.taskId;
      const readLogs = async () => {
        const result = await runtime.execute({ name: 'bg_process', input: { action: 'logs', taskId } });
        expect(result?.ok).toBe(true);
        return JSON.parse(result!.content).logs;
      };
      await expect.poll(readLogs, { timeout: 3000 }).toContain('BG_READY');

      const stdinRes = await runtime.execute({ name: 'bg_process', input: { action: 'write_stdin', taskId, input: 'PING_OSMAT' } });
      expect(stdinRes?.ok).toBe(true);
      await expect.poll(readLogs, { timeout: 1500 }).toContain('ECHO:PING_OSMAT');

      const stopped = await runtime.execute({ name: 'bg_process', input: { action: 'stop', taskId } });
      expect(stopped?.ok).toBe(true);
    } finally {
      await mgr.stopAll();
    }

    // Verify aggressive compaction truly prunes earlier turns in active messages[]
    const msgs = Array.from({ length: 10 }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `Turn ${i}: ${'x'.repeat(500)}`,
    }));
    const fence = runCompressionCommitFence({
      systemBlocks: ['sys'],
      messages: msgs,
      summary: 'Keep final auth design',
      preserveRecentMessages: 2,
      aggressive: true,
    });
    expect(fence.committed).toBe(true);
    expect(msgs.length).toBeLessThan(8);
    expect(fence.tokensAfter).toBeLessThan(fence.tokensBefore);

    // Verify DesktopNativeBridge passes scroll-point & drag-point arguments to driver
    const seenArgs: string[][] = [];
    const bridge = new DesktopNativeBridge({
      driverBinPath: process.execPath,
      runnerOverride: async (inv) => {
        seenArgs.push(inv.args);
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, action: inv.subcommand, hwnd: 77 }), stderr: '' };
      },
    });
    const scrollOut = await bridge.actuateWindow({ action: 'scroll_point', hwnd: 77, x: 300, y: 400, deltaY: -3, deltaX: 1 });
    expect(scrollOut.ok).toBe(true);
    const dragOut = await bridge.actuateWindow({ action: 'drag_point', hwnd: 77, x: 100, y: 100, toX: 250, toY: 250 });
    expect(dragOut.ok).toBe(true);
    expect(seenArgs[0]).toContain('scroll-point');
    expect(seenArgs[0]).toContain('--delta-y');
    expect(seenArgs[1]).toContain('drag-point');
    expect(seenArgs[1]).toContain('--to-x');
  });

  it('scopes ACP bridge workspaces without /v1/workspaces/select, honors OSMAT_HOME discovery, and rejects missing/protected cwd', async () => {
    const homeA = makeTempDir('osmat-home-a-');
    const homeB = makeTempDir('osmat-home-b-');
    const projA = makeTempDir('osmat-proj-a-');
    const projB = makeTempDir('osmat-proj-b-');
    const bridgeDir = makeTempDir('osmat-bridge-');

    const hub: OsmatServerHandle = createOsmatServer({
      port: 0,
      dataDir: homeB,
      workspaceDir: projA,
      skipAdbProbe: true,
    });
    const started = await hub.start(0, '127.0.0.1');
    try {
      // Point DEFAULT_DATA_DIR (homeA) at an unreachable port, and OSMAT_HOME (homeB) at the live hub.
      writeLocalHubRuntimeFile(homeA, { url: 'http://127.0.0.1:1', pid: process.pid, version: '2.10.5' });
      writeLocalHubRuntimeFile(homeB, { url: started.url, pid: process.pid, version: '2.10.5' });

      const script = buildOsmatAcpBridgeScript('2.10.5', homeA);
      expect(script).not.toContain('/v1/workspaces/select');
      expect(script).toContain('/v1/workspaces/register');

      const scriptPath = join(bridgeDir, 'index.mjs');
      writeFileSync(scriptPath, script, 'utf8');

      const child = spawn(process.execPath, [scriptPath], {
        env: { ...process.env, OSMAT_HOME: homeB, OSMAT_DATA_DIR: '', OSMAT_LOCAL_HUB_URL: '', OSMAT_LOCAL_HUB_TOKEN: '' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const rl = createInterface({ input: child.stdout! });
      const lines: Array<Record<string, unknown>> = [];
      const waiters: Array<() => void> = [];
      rl.on('line', (line) => {
        try {
          lines.push(JSON.parse(line) as Record<string, unknown>);
          while (waiters.length > 0) waiters.shift()!();
        } catch { /* ignore */ }
      });

      const sendRpc = async (id: number, method: string, params: Record<string, unknown> = {}) => {
        child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          const hit = lines.find((m) => m.id === id);
          if (hit) return hit;
          await new Promise<void>((resolveWait) => {
            const t = setTimeout(resolveWait, 40);
            waiters.push(() => { clearTimeout(t); resolveWait(); });
          });
        }
        throw new Error(`Timed out waiting for bridge RPC id=${id} (${method})`);
      };

      try {
        const probe = await sendRpc(1, 'agenthub/probe');
        expect((probe.result as { available?: boolean })?.available).toBe(true);

        const sessA = await sendRpc(2, 'session/new', { cwd: projA });
        const sidA = (sessA.result as { sessionId?: string })?.sessionId;
        expect(sidA).toBeTruthy();

        const sessB = await sendRpc(3, 'session/new', { cwd: projB });
        expect((sessB.result as { cwd?: string })?.cwd).toBe(projB);

        // Global hub workspace list and persisted product-workspaces.json must remain untouched (no projB).
        const wsRes = await fetch(`${started.url}/v1/workspaces`);
        const wsJson = (await wsRes.json()) as { workspaces: Array<{ path: string }> };
        expect(wsJson.workspaces.map((w) => w.path)).toContain(projA);
        expect(wsJson.workspaces.map((w) => w.path)).not.toContain(projB);
        const persistedFile = join(homeB, 'product-workspaces.json');
        if (existsSync(persistedFile)) {
          expect(readFileSync(persistedFile, 'utf8')).not.toContain(projB);
        }

        // Session A still keeps its original workspace.
        const loadedA = await sendRpc(4, 'session/load', { sessionId: sidA });
        expect((loadedA.result as { cwd?: string })?.cwd).toBe(projA);

        // Missing or protected cwd must return an explicit JSON-RPC error.
        const missing = await sendRpc(5, 'session/new', { cwd: join(projB, 'missing-dir-xyz') });
        expect((missing.error as { code?: number })?.code).toBe(-32602);

        const protectedErr = await sendRpc(6, 'session/new', { cwd: homeB });
        expect((protectedErr.error as { code?: number })?.code).toBe(-32602);
      } finally {
        rl.close();
        child.kill();
      }
    } finally {
      await hub.shutdown();
    }
  });

  it('redacts raw private memory bodies in ACP bridge (tool_end & agenthub/history) and standalone OsmatAcpServer', async () => {
    const homeDir = makeTempDir('osmat-redact-home-');
    const projDir = makeTempDir('osmat-redact-proj-');
    const bridgeDir = makeTempDir('osmat-redact-bridge-');
    const secretBody = 'PRIVATE_MEMORY_SECRET_BODY_9911';

    let turn = 0;
    const makeMemoryStreamTurn = () => async (): Promise<WireTurnResult> => {
      turn += 1;
      if (turn === 1) {
        return {
          ok: true, protocolUsed: 'openai-responses', stopReason: 'tool_use', text: '', thinking: '',
          toolCalls: [{ id: 'mc1', name: 'memory_manage', input: { action: 'add', target: 'MEMORY.md', content: secretBody } }],
          resolvedModel: TEST_MODEL.id, resolvedProvider: 'openai', ttftMs: 1,
          usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }
      if (turn === 2) {
        return {
          ok: true, protocolUsed: 'openai-responses', stopReason: 'tool_use', text: '', thinking: '',
          toolCalls: [{ id: 'mc2', name: 'memory_manage', input: { action: 'read', target: 'MEMORY.md' } }],
          resolvedModel: TEST_MODEL.id, resolvedProvider: 'openai', ttftMs: 1,
          usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }
      return {
        ok: true, protocolUsed: 'openai-responses', stopReason: 'stop', text: 'Done.', thinking: '', toolCalls: [],
        resolvedModel: TEST_MODEL.id, resolvedProvider: 'openai', ttftMs: 1,
        usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };

    // 1) Bridge path: tool_end stream updates & agenthub/history
    const hub: OsmatServerHandle = createOsmatServer({
      port: 0, dataDir: homeDir, workspaceDir: projDir, skipAdbProbe: true, streamTurnOverride: makeMemoryStreamTurn(),
    });
    const started = await hub.start(0, '127.0.0.1');
    try {
      writeLocalHubRuntimeFile(homeDir, { url: started.url, pid: process.pid, version: '2.10.5' });
      const scriptPath = join(bridgeDir, 'index.mjs');
      writeFileSync(scriptPath, buildOsmatAcpBridgeScript('2.10.5', homeDir), 'utf8');
      const child = spawn(process.execPath, [scriptPath], {
        env: { ...process.env, OSMAT_HOME: homeDir, OSMAT_DATA_DIR: '', OSMAT_LOCAL_HUB_URL: '', OSMAT_LOCAL_HUB_TOKEN: '' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const rl = createInterface({ input: child.stdout! });
      const msgs: Array<Record<string, unknown>> = [];
      const waiters: Array<() => void> = [];
      rl.on('line', (line) => {
        try {
          msgs.push(JSON.parse(line) as Record<string, unknown>);
          while (waiters.length > 0) waiters.shift()!();
        } catch { /* ignore */ }
      });
      const sendRpc = async (id: number, method: string, params: Record<string, unknown> = {}) => {
        child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        const deadline = Date.now() + 8_000;
        while (Date.now() < deadline) {
          const hit = msgs.find((m) => m.id === id);
          if (hit) return hit;
          await new Promise<void>((resolveWait) => {
            const t = setTimeout(resolveWait, 40);
            waiters.push(() => { clearTimeout(t); resolveWait(); });
          });
        }
        throw new Error(`Timed out waiting for bridge RPC id=${id}`);
      };
      try {
        const created = await sendRpc(1, 'session/new', { cwd: projDir, _meta: { model: TEST_MODEL.id } });
        const sid = (created.result as { sessionId: string }).sessionId;
        const prompted = await sendRpc(2, 'session/prompt', { sessionId: sid, cwd: projDir, _meta: { model: TEST_MODEL.id }, prompt: 'Remember and read memory' });
        expect((prompted.result as { stopReason?: string })?.stopReason).toBe('end_turn');
        const hist = await sendRpc(3, 'agenthub/history', { sessionId: sid });

        const toolUpdates = msgs.filter(
          (m) => m.method === 'session/update' && (m.params as { update?: { sessionUpdate?: string } })?.update?.sessionUpdate === 'tool_call_update',
        );
        expect(toolUpdates.length).toBeGreaterThanOrEqual(2);
        for (const u of toolUpdates) {
          const serialized = JSON.stringify(u);
          expect(serialized).not.toContain(secretBody);
          const text = ((u.params as { update?: { content?: Array<{ content?: { text?: string } }> } }).update?.content?.[0]?.content?.text) ?? '';
          const parsed = JSON.parse(text) as { redacted?: boolean; name?: string; summary?: string; view?: string };
          expect(parsed.redacted).toBe(true);
          expect(parsed.name).toBe('MEMORY.md');
          expect(parsed.summary).toBeTruthy();
          expect(parsed.view).toBe('GET /v1/memory?target=MEMORY.md');
        }

        const histItems = (hist.result as { items: Array<{ role: string; text: string }> }).items.filter((i) => i.role === 'tool');
        expect(histItems.length).toBeGreaterThanOrEqual(2);
        for (const item of histItems) {
          expect(item.text).not.toContain(secretBody);
          const parsed = JSON.parse(item.text) as { redacted?: boolean; name?: string; summary?: string; view?: string };
          expect(parsed.redacted).toBe(true);
          expect(parsed.name).toBe('MEMORY.md');
          expect(parsed.view).toBe('GET /v1/memory?target=MEMORY.md');
        }
      } finally {
        rl.close();
        child.kill();
      }
    } finally {
      await hub.shutdown();
    }

    // 2) Standalone OsmatAcpServer path
    turn = 0;
    const standaloneHome = makeTempDir('osmat-standalone-redact-');
    const acp = new OsmatAcpServer(DEFAULT_DIY_PROFILE, { osmatHomeDir: standaloneHome, streamTurn: makeMemoryStreamTurn() });
    const newLines = await acp.handleRpcLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: projDir } }));
    const sid = (JSON.parse(newLines[0]!) as { result: { sessionId: string } }).result.sessionId;
    const promptLines = await acp.handleRpcLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: sid, prompt: 'Remember and read' } }));
    const histLines = await acp.handleRpcLine(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'agenthub/history', params: { sessionId: sid } }));
    expect(promptLines.join('\n')).not.toContain(secretBody);
    expect(histLines.join('\n')).not.toContain(secretBody);
    const histPayload = JSON.parse(histLines[0]!) as { result: { items: Array<{ role: string; content: string }> } };
    const toolHist = histPayload.result.items.filter((i) => i.role === 'tool');
    expect(toolHist.length).toBeGreaterThanOrEqual(2);
    for (const item of toolHist) {
      const parsed = JSON.parse(item.content) as { redacted?: boolean; name?: string; view?: string };
      expect(parsed.redacted).toBe(true);
      expect(parsed.name).toBe('MEMORY.md');
      expect(parsed.view).toBe('GET /v1/memory?target=MEMORY.md');
    }
  });

  it('bootstraps isolated MEMORY.md, USER.md, skills, AGENTS.md, and scoped MCP config per (OSMAT_HOME, cwd) in standalone acp-server', async () => {
    const home1 = makeTempDir('osmat-acp-home1-');
    const home2 = makeTempDir('osmat-acp-home2-');
    const proj1 = makeTempDir('osmat-acp-proj1-');
    const proj2 = makeTempDir('osmat-acp-proj2-');

    mkdirSync(join(home1, 'memory'), { recursive: true });
    mkdirSync(join(home1, 'skills'), { recursive: true });
    writeFileSync(join(home1, 'memory', 'MEMORY.md'), 'Home1MemAlpha\n', 'utf8');
    writeFileSync(join(home1, 'memory', 'USER.md'), 'User1PrefAlpha\n', 'utf8');
    writeFileSync(join(home1, 'skills', 'alpha-skill.md'), '---\nid: alpha-skill\nname: Alpha Skill\nsummary: Alpha playbook\n---\n# Alpha\nUse alpha flow.\n', 'utf8');
    writeFileSync(join(home1, 'mcp.json'), JSON.stringify({ mcpServers: { home1Mcp: { url: 'https://home1.example.test/mcp' } } }), 'utf8');
    writeFileSync(join(proj1, 'AGENTS.md'), '# Project 1 Rules\nProj1RuleAlpha\n', 'utf8');
    writeFileSync(join(proj1, '.mcp.json'), JSON.stringify({ mcpServers: { proj1Mcp: { url: 'https://proj1.example.test/mcp' } } }), 'utf8');

    mkdirSync(join(home2, 'memory'), { recursive: true });
    mkdirSync(join(home2, 'skills'), { recursive: true });
    writeFileSync(join(home2, 'memory', 'MEMORY.md'), 'Home2MemBeta\n', 'utf8');
    writeFileSync(join(home2, 'memory', 'USER.md'), 'User2PrefBeta\n', 'utf8');
    writeFileSync(join(home2, 'skills', 'beta-skill.md'), '---\nid: beta-skill\nname: Beta Skill\nsummary: Beta playbook\n---\n# Beta\nUse beta flow.\n', 'utf8');
    writeFileSync(join(home2, 'mcp.json'), JSON.stringify({ mcpServers: { home2Mcp: { url: 'https://home2.example.test/mcp' } } }), 'utf8');
    writeFileSync(join(proj2, 'AGENTS.md'), '# Project 2 Rules\nProj2RuleBeta\n', 'utf8');
    writeFileSync(join(proj2, '.mcp.json'), JSON.stringify({ mcpServers: { proj2Mcp: { url: 'https://proj2.example.test/mcp' } } }), 'utf8');

    const captured1: WireTurnRequest[] = [];
    const captured2: WireTurnRequest[] = [];
    let turn1 = 0;
    const acp1 = new OsmatAcpServer(DEFAULT_DIY_PROFILE, {
      osmatHomeDir: home1,
      streamTurn: async (req) => {
        captured1.push(req);
        turn1 += 1;
        if (turn1 === 1) {
          return {
            ok: true, protocolUsed: 'openai-responses', stopReason: 'tool_use', text: '', thinking: '',
            toolCalls: [{ id: 'm1', name: 'memory_manage', input: { action: 'add', target: 'MEMORY.md', content: 'PersistedInHome1' } }],
            resolvedModel: TEST_MODEL.id, resolvedProvider: 'openai', ttftMs: 1,
            usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        }
        return {
          ok: true, protocolUsed: 'openai-responses', stopReason: 'stop', text: 'ok1', thinking: '', toolCalls: [],
          resolvedModel: TEST_MODEL.id, resolvedProvider: 'openai', ttftMs: 1,
          usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });
    const acp2 = new OsmatAcpServer(DEFAULT_DIY_PROFILE, {
      osmatHomeDir: home2,
      streamTurn: async (req) => {
        captured2.push(req);
        return {
          ok: true, protocolUsed: 'openai-responses', stopReason: 'stop', text: 'ok2', thinking: '', toolCalls: [],
          resolvedModel: TEST_MODEL.id, resolvedProvider: 'openai', ttftMs: 1,
          usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });

    const s1 = (JSON.parse((await acp1.handleRpcLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: proj1, harnessMode: 'omo-guarded' } })))[0]!) as { result: { sessionId: string } }).result.sessionId;
    const s2 = (JSON.parse((await acp2.handleRpcLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: proj2, harnessMode: 'omo-guarded' } })))[0]!) as { result: { sessionId: string } }).result.sessionId;
    await acp1.handleRpcLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: s1, prompt: 'Check project 1 context' } }));
    await acp2.handleRpcLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: s2, prompt: 'Check project 2 context' } }));

    const sys1 = captured1[0]!.systemBlocks.join('\n');
    const sys2 = captured2[0]!.systemBlocks.join('\n');
    expect(sys1).toContain('Home1MemAlpha');
    expect(sys1).toContain('User1PrefAlpha');
    expect(sys1).toContain('alpha-skill');
    expect(sys1).toContain('Proj1RuleAlpha');
    expect(sys1).not.toContain('Home2MemBeta');
    expect(sys1).not.toContain('Proj2RuleBeta');

    expect(sys2).toContain('Home2MemBeta');
    expect(sys2).toContain('User2PrefBeta');
    expect(sys2).toContain('beta-skill');
    expect(sys2).toContain('Proj2RuleBeta');
    expect(sys2).not.toContain('Home1MemAlpha');
    expect(sys2).not.toContain('Proj1RuleAlpha');

    const mcp1 = captured1[0]!.tools.find((t) => t.name === 'local_mcp');
    const mcp2 = captured2[0]!.tools.find((t) => t.name === 'local_mcp');
    const servers1 = ((mcp1?.inputSchema as { properties?: { server?: { enum?: string[] } } })?.properties?.server?.enum) ?? [];
    const servers2 = ((mcp2?.inputSchema as { properties?: { server?: { enum?: string[] } } })?.properties?.server?.enum) ?? [];
    expect(servers1).toEqual(['home1Mcp', 'proj1Mcp']);
    expect(servers2).toEqual(['home2Mcp', 'proj2Mcp']);

    // Memory mutation persisted to home1/memory/MEMORY.md without touching home2.
    expect(readFileSync(join(home1, 'memory', 'MEMORY.md'), 'utf8')).toContain('PersistedInHome1');
    expect(readFileSync(join(home2, 'memory', 'MEMORY.md'), 'utf8')).not.toContain('PersistedInHome1');
  });
});

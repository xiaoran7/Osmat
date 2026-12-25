import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { HarnessDecision, ModelDescriptor, WireTurnRequest, WireTurnResult } from '@osmat/protocol';
import {
  analyzeTaskPrompt,
  compileThreeTierSystemPrompt,
  resolvePermissionPolicy,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
  runCompressionCommitFence,
} from '@osmat/harness';
import { DEFAULT_DIY_PROFILE } from '@osmat/plugins';
import { createHardwareApprovalRequest } from '@osmat/mobile-bridge';
import { BackgroundProcessManager, buildBgProcessToolsRuntime } from '../src/bg-process-manager.js';
import { DesktopNativeBridge } from '../src/desktop-bridge.js';
import { composeExtraToolRuntimes } from '../src/dovet-agent-tools.js';
import { createOsmatServer } from '../src/index.js';
import { buildLocalMcpToolsRuntime, disposeLocalMcpPool, loadLocalMcpServers, resolveLocalMcpConfigPath } from '../src/mcp-client.js';
import { ProductStore } from '../src/product-store.js';
import { createServerHostToolHandlers } from '../src/production-executors.js';
import { resolveWorkspaceSkills } from '../src/skill-sync.js';
import { executeSafeWebSearch } from '../src/ssrf-fetch.js';
import { NodeWorkspaceOperations } from '../src/workspace-ops.js';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  disposeLocalMcpPool();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  delete process.env.OSMAT_SEARXNG_URL;
  delete process.env.BRAVE_SEARCH_API_KEY;
  delete process.env.TAVILY_API_KEY;
  delete process.env.OSMAT_MCP_CONFIG;
  delete process.env.OSMAT_HOME;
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
      const catastrophicCmds = [
        'rm -rf /',
        'rm -r -f /',
        'rm --recursive --force /',
        'bcdedit',
        'cipher /w',
        'del /f /s C:\\',
        'Remove-Item -Recurse C:\\',
        'format C:',
        'reboot',
      ];
      for (const command of catastrophicCmds) {
        const blocked = await runtime.execute({ name: 'bg_process', input: { action: 'start', command } });
        expect(blocked?.ok, `expected rejection for: ${command}`).toBe(false);
        expect(blocked?.content).toContain('Refused catastrophic command');
      }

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

  it('reconciles global disk edits/deletes, updates nested SKILL.md in place, preserves disable/delete across restart, and isolates 2 homes & 2 projects', async () => {
    const homeA = makeTempDir('osmat-home-a-');
    const homeB = makeTempDir('osmat-home-b-');
    const projA = makeTempDir('osmat-proj-a-');
    const projB = makeTempDir('osmat-proj-b-');

    const nestedDir = join(homeA, 'skills', 'nested-ops');
    mkdirSync(nestedDir, { recursive: true });
    const nestedFile = join(nestedDir, 'SKILL.md');
    writeFileSync(
      nestedFile,
      '---\nid: nested-ops\nname: Nested Ops\ncategory: devops\nsummary: Nested disk skill\nautoLoad: true\nenabled: true\n---\nNESTED_OPS_V1\n',
      'utf8',
    );
    mkdirSync(join(projA, '.Osmat', 'skills', 'proj-a-only'), { recursive: true });
    writeFileSync(
      join(projA, '.Osmat', 'skills', 'proj-a-only', 'SKILL.md'),
      '---\nid: proj-a-only\nname: Project A Rule\nautoLoad: true\n---\nPROJECT_A_SECRET_RULE\n',
      'utf8',
    );
    mkdirSync(join(projB, '.Osmat', 'skills'), { recursive: true });
    writeFileSync(
      join(projB, '.Osmat', 'skills', 'proj-b-only.md'),
      '---\nid: proj-b-only\nname: Project B Rule\nautoLoad: true\n---\nPROJECT_B_SECRET_RULE\n',
      'utf8',
    );

    const storeA1 = new ProductStore({ dataDir: homeA, workspaceRoot: projA });
    const storeB = new ProductStore({ dataDir: homeB, workspaceRoot: projB });
    try {
      expect(storeA1.getSkill('nested-ops')?.content).toContain('NESTED_OPS_V1');
      expect(storeB.getSkill('nested-ops')).toBeUndefined();

      writeFileSync(
        nestedFile,
        '---\nid: nested-ops\nname: Nested Ops\ncategory: devops\nsummary: Nested disk skill\nautoLoad: true\nenabled: true\n---\nNESTED_OPS_V2_EDITED\n',
        'utf8',
      );
      expect(storeA1.getSkill('nested-ops')?.content).toContain('NESTED_OPS_V2_EDITED');

      expect(storeA1.toggleSkill('nested-ops', false).ok).toBe(true);
      expect(existsSync(join(homeA, 'skills', 'nested-ops.md'))).toBe(false);
      expect(readFileSync(nestedFile, 'utf8')).toContain('enabled: false');

      const resA = resolveWorkspaceSkills(storeA1, projA);
      const resB = resolveWorkspaceSkills(storeA1, projB);
      expect(resA.skills.find((s) => s.id === 'proj-a-only')?.source).toBe('project');
      expect(resA.skills.some((s) => s.id === 'proj-b-only')).toBe(false);
      expect(resB.skills.find((s) => s.id === 'proj-b-only')?.source).toBe('project');
      expect(resB.skills.some((s) => s.id === 'proj-a-only')).toBe(false);
      expect(resA.skills.find((s) => s.id === 'mobile-smart-shopping')?.source).toBe('builtin');
      expect(resA.skills.find((s) => s.id === 'nested-ops')?.source).toBe('global');

      expect(storeA1.listSkills().some((s) => s.id === 'proj-a-only')).toBe(false);
      expect(existsSync(join(homeA, 'skills', 'proj-a-only.md'))).toBe(false);
      expect(resA.registry.delete('proj-a-only').ok).toBe(false);

      const promptModel = { ...TEST_MODEL, displayName: 'GPT-5.4', tierReasons: ['frontier'], supportedEfforts: ['low', 'medium', 'high'] as const, preferredWireApi: 'openai-responses' as const };
      const decision = routeTaskAndModel(promptModel, analyzeTaskPrompt('check project', 'desktop'), DEFAULT_DIY_PROFILE, 'pi-sovereign');
      const previewA = compileThreeTierSystemPrompt({
        model: promptModel, decision, diy: DEFAULT_DIY_PROFILE,
        capabilities: { platform: 'linux', workspaceRoot: projA },
        skills: resA.skills, conversationDate: '2026-12-22',
      });
      expect(previewA.combinedText).toContain('PROJECT_A_SECRET_RULE');
      expect(previewA.combinedText).not.toContain('PROJECT_B_SECRET_RULE');
      expect(previewA.combinedText).not.toContain('NESTED_OPS_V2_EDITED');

      await storeA1.flush();
    } finally {
      storeA1.close();
      storeB.close();
    }

    const storeA2 = new ProductStore({ dataDir: homeA, workspaceRoot: projA });
    try {
      expect(storeA2.getSkill('nested-ops')?.enabled).toBe(false);
      rmSync(nestedFile, { force: true });
      expect(storeA2.listSkills().some((s) => s.id === 'nested-ops')).toBe(false);
      await storeA2.flush();
    } finally {
      storeA2.close();
    }

    const storeA3 = new ProductStore({ dataDir: homeA, workspaceRoot: projA });
    try {
      expect(storeA3.listSkills().some((s) => s.id === 'nested-ops')).toBe(false);
    } finally {
      storeA3.close();
    }
  });

  it('returns lightweight registeredTools & deferredToolNames in /v1/prompt/compile matching /v1/runs/stream and invalidates cache on skill edits without breaking memory freeze', async () => {
    const wsDir = makeTempDir('osmat-compile-ws-');
    const dataDir = makeTempDir('osmat-compile-data-');
    const cfgPath = join(dataDir, 'mcp.json');
    writeFileSync(cfgPath, JSON.stringify({ mcpServers: { docsHttp: { url: 'https://mcp.example.test/rpc' } } }), 'utf8');
    process.env.OSMAT_MCP_CONFIG = cfgPath;

    const liveTurnTools: string[][] = [];
    const srv = createOsmatServer({
      port: 0, workspaceDir: wsDir, dataDir, skipAdbProbe: true,
      streamTurnOverride: async (req: WireTurnRequest): Promise<WireTurnResult> => {
        liveTurnTools.push(req.tools.map((t) => t.name));
        return {
          ok: true, protocolUsed: 'openai-responses', stopReason: 'end_turn',
          text: 'ok', thinking: '', toolCalls: [],
          resolvedModel: req.model.id, resolvedProvider: req.model.provider, ttftMs: 1,
          usage: { inputTokens: 10, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });
    const { url } = await srv.start(0, '127.0.0.1');
    try {
      const sessJson = (await (await fetch(`${url}/v1/sessions`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Compile Parity', workspacePath: wsDir, modelId: 'gpt-5.4', harnessMode: 'pi-sovereign' }),
      })).json()) as { session: { sessionId: string } };
      const sessionId = sessJson.session.sessionId;

      const compileReq = () =>
        fetch(`${url}/v1/prompt/compile`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId, workspacePath: wsDir, modelId: 'gpt-5.4', harnessMode: 'pi-sovereign' }),
        }).then((r) => r.json() as Promise<{
          ok: boolean; fromCache: boolean;
          prompt: {
            activeToolNames: string[]; deferredToolNames?: string[];
            registeredTools?: Array<{ name: string; description: string; inputSchema?: unknown }>;
            activeSkillIds: string[]; combinedText: string; cachePrefixPreserved: boolean;
          };
        }>);

      const first = await compileReq();
      expect(first.ok).toBe(true);
      expect(first.fromCache).toBe(false);
      const registeredNames = (first.prompt.registeredTools ?? []).map((t) => t.name);
      expect(registeredNames).toContain('local_mcp');
      expect(registeredNames).toContain('bg_process');
      expect(first.prompt.deferredToolNames).toContain('local_mcp');
      expect(first.prompt.deferredToolNames).toContain('bg_process');
      expect((first.prompt.registeredTools ?? []).every((t) => typeof t.description === 'string' && t.description.trim().length > 0 && t.inputSchema === undefined)).toBe(true);

      const runRes = await fetch(`${url}/v1/runs/stream`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId, prompt: 'Inspect workspace', workspacePath: wsDir,
          modelId: 'gpt-5.4', harnessMode: 'pi-sovereign', disableApprovals: true,
        }),
      });
      await runRes.text();
      expect(liveTurnTools[0]).toEqual(first.prompt.activeToolNames);

      // Memory mutation keeps live promptCache frozen (preserves KV-Cache contract)
      await fetch(`${url}/v1/memory`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'add', target: 'USER.md', content: 'Frozen memory note.' }),
      });
      const afterMem = await compileReq();
      expect(afterMem.fromCache).toBe(true);
      expect(afterMem.prompt.combinedText).not.toContain('Frozen memory note.');

      // Skill create / toggle / delete immediately invalidate cache while preserving prefix hash
      const createdJson = (await (await fetch(`${url}/v1/skills`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Release Audit', category: 'code', summary: 'Verify checklist', content: 'Check git status.', autoLoad: true }),
      })).json()) as { ok: boolean; skill?: { id: string } };
      expect(createdJson.ok).toBe(true);
      const customSkillId = createdJson.skill!.id;

      const afterCreate = await compileReq();
      expect(afterCreate.fromCache).toBe(false);
      expect(afterCreate.prompt.cachePrefixPreserved).toBe(true);
      expect(afterCreate.prompt.activeSkillIds).toContain(customSkillId);

      await fetch(`${url}/v1/skills/${encodeURIComponent(customSkillId)}`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }),
      });
      const afterToggle = await compileReq();
      expect(afterToggle.fromCache).toBe(false);
      expect(afterToggle.prompt.activeSkillIds).not.toContain(customSkillId);

      await fetch(`${url}/v1/skills/${encodeURIComponent(customSkillId)}`, { method: 'DELETE' });
      expect((await compileReq()).ok).toBe(true);
    } finally {
      await srv.shutdown();
    }
  });

  it('isolates scoped home/project MCP configs, runs Streamable HTTP lifecycle, binds extra executors, and preserves allowedTools', async () => {
    const root = makeTempDir('osmat-mcp-scoped-');
    const homeA = join(root, 'home-a');
    const homeB = join(root, 'home-b');
    const projA = join(root, 'proj-a');
    const projB = join(root, 'proj-b');
    mkdirSync(homeA, { recursive: true });
    mkdirSync(homeB, { recursive: true });
    mkdirSync(join(projA, '.Osmat'), { recursive: true });
    mkdirSync(join(projB, '.Osmat'), { recursive: true });

    const lifecycleLog: Array<{ method: string; rpcMethod?: string; sessionId?: string }> = [];
    let sessionSeq = 0;
    let forceErrorOnCall = false;
    const httpSrv = createServer((req, res) => {
      const sid = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'] : undefined;
      if (req.method === 'DELETE') {
        lifecycleLog.push({ method: 'DELETE', sessionId: sid });
        res.writeHead(204);
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { id?: number; method?: string };
        lifecycleLog.push({ method: req.method ?? 'POST', rpcMethod: body.method, sessionId: sid });
        if (body.method === 'initialize') {
          const nextSid = `http-sid-${++sessionSeq}`;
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
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'ping_http', description: 'Ping' }] } }));
          return;
        }
        if (body.method === 'tools/call') {
          if (forceErrorOnCall) {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'simulated failure' }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'pong-ok' }] } }));
          return;
        }
        res.writeHead(400);
        res.end();
      });
    });
    await new Promise<void>((r) => httpSrv.listen(0, '127.0.0.1', r));
    const addr = httpSrv.address();
    const httpUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/mcp`;

    try {
      process.env.OSMAT_HOME = homeA;
      writeFileSync(
        join(homeA, 'mcp.json'),
        JSON.stringify({ mcpServers: { sharedSrv: { url: httpUrl }, disabledByProj: { url: httpUrl }, homeAOnly: { url: httpUrl } } }),
        'utf8',
      );
      writeFileSync(
        join(projA, '.Osmat', 'mcp.json'),
        JSON.stringify({ mcpServers: { sharedSrv: { url: httpUrl, headers: { 'x-scope': 'proj-a' } }, disabledByProj: { disabled: true }, projAOnly: { url: httpUrl } } }),
        'utf8',
      );
      writeFileSync(
        join(projB, '.Osmat', 'mcp.json'),
        JSON.stringify({ mcpServers: { homeAOnly: { enabled: false }, projBOnly: { url: httpUrl } } }),
        'utf8',
      );

      expect(resolveLocalMcpConfigPath({ osmatHomeDir: homeB })).toBe(join(homeB, 'mcp.json'));
      expect(resolveLocalMcpConfigPath({ osmatHomeDir: homeB, workspaceRoot: projA })).toBe(join(projA, '.Osmat', 'mcp.json'));
      expect(loadLocalMcpServers({ osmatHomeDir: homeA, workspaceRoot: projA }).map((s) => `${s.name}:${s.source}`)).toEqual([
        'sharedSrv:project',
        'homeAOnly:home',
        'projAOnly:project',
      ]);
      expect(loadLocalMcpServers({ osmatHomeDir: homeB })).toEqual([]);
      expect(loadLocalMcpServers({ osmatHomeDir: homeB, workspaceRoot: projB }).map((s) => `${s.name}:${s.source}`)).toEqual(['projBOnly:project']);

      const envCfg = join(root, 'env-mcp.json');
      writeFileSync(envCfg, JSON.stringify({ mcpServers: { envSrv: { url: httpUrl } } }), 'utf8');
      process.env.OSMAT_MCP_CONFIG = envCfg;
      expect(loadLocalMcpServers({ osmatHomeDir: homeB }).map((s) => `${s.name}:${s.source}`)).toEqual(['envSrv:env']);
      delete process.env.OSMAT_MCP_CONFIG;

      // Streamable HTTP lifecycle (one-shot pooled:false sends immediate DELETE, pooled sends DELETE on dispose)
      const rtOneShot = buildLocalMcpToolsRuntime({ osmatHomeDir: homeA, workspaceRoot: projA, pooled: false });
      expect(rtOneShot).not.toBeNull();
      const listRes = await rtOneShot!.execute({ name: 'local_mcp', input: { server: 'sharedSrv', action: 'list_tools' } });
      expect(listRes?.ok).toBe(true);
      expect(JSON.parse(listRes!.content)).toMatchObject({ ok: true, server: 'sharedSrv', source: 'project' });
      expect(lifecycleLog.map((e) => e.rpcMethod ?? e.method)).toEqual([
        'initialize',
        'notifications/initialized',
        'tools/list',
        'DELETE',
      ]);
      expect(lifecycleLog[1]?.sessionId).toBe('http-sid-1');
      expect(lifecycleLog[3]?.sessionId).toBe('http-sid-1');

      lifecycleLog.length = 0;
      forceErrorOnCall = true;
      const errRes = await rtOneShot!.execute({ name: 'local_mcp', input: { server: 'sharedSrv', action: 'call_tool', tool: 'ping_http' } });
      expect(errRes?.ok).toBe(false);
      expect(lifecycleLog.map((e) => e.rpcMethod ?? e.method)).toEqual([
        'initialize',
        'notifications/initialized',
        'tools/call',
        'DELETE',
      ]);
      forceErrorOnCall = false;

      // Bound executor routing & duplicate tool disambiguation in composeExtraToolRuntimes
      const callsSeen: string[] = [];
      const composed = composeExtraToolRuntimes([
        {
          runtimeId: 'alpha',
          tools: [{ name: 'dup_tool', description: 'from alpha', inputSchema: { type: 'object', properties: {} } }],
          execute: async (call) => { callsSeen.push(`alpha:${call.name}`); return null; },
        },
        {
          runtimeId: 'beta',
          tools: [{ name: 'dup_tool', description: 'from beta', inputSchema: { type: 'object', properties: {} } }],
          execute: async (call) => { callsSeen.push(`beta:${call.name}`); return { ok: true, content: `beta-handled:${call.name}` }; },
        },
      ]);
      expect(composed.extraTools?.map((t) => t.name)).toEqual(['dup_tool', 'dup_tool__beta']);
      expect(await composed.extraToolExecutor!({ name: 'dup_tool', input: {} })).toBeNull();
      expect(await composed.extraToolExecutor!({ name: 'dup_tool__beta', input: {} })).toEqual({ ok: true, content: 'beta-handled:dup_tool' });
      expect(callsSeen).toEqual(['alpha:dup_tool', 'beta:dup_tool']);

      // Disconnected HTTP MCP server returns structured error without hanging
      await new Promise<void>((r) => httpSrv.close(() => r()));
      const discRes = await rtOneShot!.execute({ name: 'local_mcp', input: { server: 'sharedSrv', action: 'list_tools' } });
      expect(discRes?.ok).toBe(false);
      expect(discRes?.isError).toBe(true);
      expect(JSON.parse(discRes!.content)).toMatchObject({ ok: false, server: 'sharedSrv' });
    } finally {
      try { httpSrv.close(); } catch { /* already closed */ }
    }
  });

  it('invalidates live and preview prompt caches on PUT /v1/mcp/local/config and POST /v1/mcp/local/reconnect across isolated homes and projects', async () => {
    const homeA = makeTempDir('osmat-mcp-cache-home-a-');
    const homeB = makeTempDir('osmat-mcp-cache-home-b-');
    const projA = makeTempDir('osmat-mcp-cache-proj-a-');
    const projB = makeTempDir('osmat-mcp-cache-proj-b-');
    mkdirSync(join(projA, '.Osmat'), { recursive: true });
    mkdirSync(join(projB, '.Osmat'), { recursive: true });

    const mcpSrv = createServer((req, res) => {
      if (req.method === 'DELETE') { res.writeHead(204); res.end(); return; }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { id?: number; method?: string };
        if (body.method === 'notifications/initialized') { res.writeHead(202); res.end(); return; }
        const isInit = body.method === 'initialize';
        const headers: Record<string, string> = isInit
          ? { 'content-type': 'application/json', 'mcp-session-id': 'mcp-cache-sid' }
          : { 'content-type': 'application/json' };
        const result = isInit
          ? { protocolVersion: '2025-03-26', capabilities: { tools: {} } }
          : { tools: [{ name: 'ping_cache', description: 'Ping' }] };
        res.writeHead(200, headers);
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
      });
    });
    await new Promise<void>((r) => mcpSrv.listen(0, '127.0.0.1', r));
    const mcpAddr = mcpSrv.address();
    const mcpUrl = `http://127.0.0.1:${typeof mcpAddr === 'object' && mcpAddr ? mcpAddr.port : 0}/mcp`;

    writeFileSync(join(homeA, 'mcp.json'), JSON.stringify({ mcpServers: { alphaSrv: { url: mcpUrl } } }), 'utf8');
    writeFileSync(join(homeB, 'mcp.json'), JSON.stringify({ mcpServers: { otherHomeSrv: { url: mcpUrl } } }), 'utf8');

    const noopStream = async (req: WireTurnRequest): Promise<WireTurnResult> => ({
      ok: true, protocolUsed: 'openai-responses', stopReason: 'end_turn',
      text: 'ok', thinking: '', toolCalls: [],
      resolvedModel: req.model.id, resolvedProvider: req.model.provider, ttftMs: 1,
      usage: { inputTokens: 10, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });
    const srvA = createOsmatServer({ port: 0, workspaceDir: projA, dataDir: homeA, skipAdbProbe: true, streamTurnOverride: noopStream });
    const srvB = createOsmatServer({ port: 0, workspaceDir: projB, dataDir: homeB, skipAdbProbe: true, streamTurnOverride: noopStream });
    const [{ url: urlA }, { url: urlB }] = await Promise.all([srvA.start(0, '127.0.0.1'), srvB.start(0, '127.0.0.1')]);
    try {
      const createSess = async (base: string, ws: string) =>
        ((await (await fetch(`${base}/v1/sessions`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'MCP Cache', workspacePath: ws, modelId: 'gpt-5.4', harnessMode: 'pi-sovereign' }),
        })).json()) as { session: { sessionId: string } }).session.sessionId;
      const [liveSidA, previewSidA, sidB] = await Promise.all([
        createSess(urlA, projA), createSess(urlA, projA), createSess(urlB, projB),
      ]);

      const compile = (base: string, sid: string, ws: string) =>
        fetch(`${base}/v1/prompt/compile`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: sid, workspacePath: ws, modelId: 'gpt-5.4', harnessMode: 'pi-sovereign', tiered: false }),
        }).then((r) => r.json() as Promise<{ ok: boolean; fromCache: boolean; prompt: { configurationHash?: string; registeredTools?: Array<{ name: string; description: string }> } }>);

      // Prime live cache on liveSidA via /v1/runs/stream, and isolated preview cache on previewSidA + sidB
      await (await fetch(`${urlA}/v1/runs/stream`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: liveSidA, prompt: 'ping', workspacePath: projA, modelId: 'gpt-5.4', harnessMode: 'pi-sovereign', disableApprovals: true }),
      })).text();
      expect((await compile(urlA, previewSidA, projA)).fromCache).toBe(false);
      expect((await compile(urlA, previewSidA, projA)).fromCache).toBe(true);
      expect((await compile(urlB, sidB, projB)).fromCache).toBe(false);
      expect((await compile(urlB, sidB, projB)).fromCache).toBe(true);

      // Invalid JSON PUT does not invalidate caches
      const badPut = await fetch(`${urlA}/v1/mcp/local/config`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ scope: 'workspace', workspacePath: projA, content: '{invalid' }),
      });
      expect(badPut.status).toBe(400);
      expect((await compile(urlA, previewSidA, projA)).fromCache).toBe(true);

      // PUT /v1/mcp/local/config adds workspace server -> invalidates both live and preview caches on srvA, leaves srvB cached
      const putAdd = await fetch(`${urlA}/v1/mcp/local/config`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ scope: 'workspace', workspacePath: projA, content: JSON.stringify({ mcpServers: { betaSrv: { url: mcpUrl } } }) }),
      });
      expect(putAdd.status).toBe(200);
      const afterAddPreview = await compile(urlA, previewSidA, projA);
      const afterAddLive = await compile(urlA, liveSidA, projA);
      expect(afterAddPreview.fromCache).toBe(false);
      expect(afterAddLive.fromCache).toBe(false);
      expect(afterAddPreview.prompt.registeredTools?.find((t) => t.name === 'local_mcp')?.description).toContain('betaSrv');
      expect((await compile(urlB, sidB, projB)).fromCache).toBe(true);

      // Re-prime preview cache, then POST /v1/mcp/local/reconnect invalidates it
      expect((await compile(urlA, previewSidA, projA)).fromCache).toBe(true);
      const reconn = await fetch(`${urlA}/v1/mcp/local/reconnect`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ server: 'betaSrv', workspacePath: projA }),
      });
      expect(reconn.status).toBe(200);
      expect((await compile(urlA, previewSidA, projA)).fromCache).toBe(false);
    } finally {
      await Promise.all([srvA.shutdown(), srvB.shutdown()]);
      try { mcpSrv.close(); } catch { /* already closed */ }
    }
  });
});

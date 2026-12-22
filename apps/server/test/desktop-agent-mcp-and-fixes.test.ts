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
import { buildLocalMcpToolsRuntime, loadLocalMcpServers } from '../src/mcp-client.js';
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

      // 1. Disk edit propagates immediately without restarting
      writeFileSync(
        nestedFile,
        '---\nid: nested-ops\nname: Nested Ops\ncategory: devops\nsummary: Nested disk skill\nautoLoad: true\nenabled: true\n---\nNESTED_OPS_V2_EDITED\n',
        'utf8',
      );
      expect(storeA1.getSkill('nested-ops')?.content).toContain('NESTED_OPS_V2_EDITED');

      // 2. Toggle updates nested SKILL.md in place without creating a duplicate flat file
      expect(storeA1.toggleSkill('nested-ops', false).ok).toBe(true);
      expect(existsSync(join(homeA, 'skills', 'nested-ops.md'))).toBe(false);
      expect(readFileSync(nestedFile, 'utf8')).toContain('enabled: false');

      // 3. Project A vs Project B layered resolution & zero cross-project leaks
      const resA = resolveWorkspaceSkills(storeA1, projA);
      const resB = resolveWorkspaceSkills(storeA1, projB);
      expect(resA.skills.find((s) => s.id === 'proj-a-only')?.source).toBe('project');
      expect(resA.skills.some((s) => s.id === 'proj-b-only')).toBe(false);
      expect(resB.skills.find((s) => s.id === 'proj-b-only')?.source).toBe('project');
      expect(resB.skills.some((s) => s.id === 'proj-a-only')).toBe(false);
      expect(resA.skills.find((s) => s.id === 'mobile-smart-shopping')?.source).toBe('builtin');
      expect(resA.skills.find((s) => s.id === 'nested-ops')?.source).toBe('global');

      // Project skills never persist into global SQLite or ~/.Osmat/skills/
      expect(storeA1.listSkills().some((s) => s.id === 'proj-a-only')).toBe(false);
      expect(existsSync(join(homeA, 'skills', 'proj-a-only.md'))).toBe(false);
      expect(resA.registry.delete('proj-a-only').ok).toBe(false);

      // Prompt preview matches layered scope and excludes disabled global skill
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

    // 4. Restart preserves disabled flag, then deleting the last disk skill removes it cleanly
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
});

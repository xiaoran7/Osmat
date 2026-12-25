import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelDescriptor, WireTurnRequest, WireTurnResult } from '@osmat/protocol';
import { DEFAULT_DIY_PROFILE } from '@osmat/plugins';
import { formatToolContentForAcp, isMemoryBearingPayload, redactMemoryToolInput } from '../src/acp-memory-redaction.js';
import { OsmatAcpServer } from '../src/acp-server.js';
import { attachAcpStdioServer } from '../src/acp-session-helpers.js';
import { ArbiterWorkspaceOps } from '../src/arbiter-workspace-ops.js';
import { bootstrapScopedAgentContext } from '../src/context-bootstrap.js';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { disposeLocalMcpPool } from '../src/mcp-client.js';
import { approveProjectMcpConfig } from '../src/mcp-trust.js';
import { buildOsmatAcpBridgeScript, writeLocalHubRuntimeFile } from '../src/osmat-acp-plugin-bridge.js';
import { createServerHostToolHandlers } from '../src/production-executors.js';
import { RepoArbiter } from '../src/repo-arbiter.js';
import { NodeWorkspaceOperations } from '../src/workspace-ops.js';

const TEST_MODEL: ModelDescriptor = {
  id: 'gpt-5.4',
  displayName: 'GPT-5.4',
  provider: 'openai',
  tier: 'frontier',
  tierReasons: ['test'],
  contextWindow: 128_000,
  supportsVision: false,
  supportsThinking: false,
  supportedEfforts: [],
  preferredWireApi: 'openai-responses',
};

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
});

describe('ACP Scoped Workspace Registration, Context Bootstrap & Memory Redaction', () => {
  it('scopes ACP bridge workspaces via /v1/workspaces/register without polluting product-workspaces.json, honors OSMAT_HOME, and supports async workspace files/git', async () => {
    const homeA = makeTempDir('osmat-home-a-');
    const homeB = makeTempDir('osmat-home-b-');
    const projA = makeTempDir('osmat-proj-a-');
    const projB = makeTempDir('osmat-proj-b-');
    const bridgeDir = makeTempDir('osmat-bridge-');
    writeFileSync(join(projB, 'hello.txt'), 'scoped-workspace-file\n', 'utf8');

    const hub: OsmatServerHandle = createOsmatServer({
      port: 0,
      dataDir: homeB,
      workspaceDir: projA,
      skipAdbProbe: true,
    });
    const started = await hub.start(0, '127.0.0.1');
    try {
      writeLocalHubRuntimeFile(homeA, { url: 'http://127.0.0.1:1', pid: process.pid, version: '2.10.7' });
      writeLocalHubRuntimeFile(homeB, { url: started.url, pid: process.pid, version: '2.10.7' });

      const script = buildOsmatAcpBridgeScript('2.10.7', homeA);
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

        // Global workspace list and product-workspaces.json must remain untouched (no projB)
        const wsRes = await fetch(`${started.url}/v1/workspaces`);
        const wsJson = (await wsRes.json()) as { workspaces: Array<{ path: string }> };
        expect(wsJson.workspaces.map((w) => w.path)).toContain(projA);
        expect(wsJson.workspaces.map((w) => w.path)).not.toContain(projB);
        const persistedFile = join(homeB, 'product-workspaces.json');
        if (existsSync(persistedFile)) {
          expect(readFileSync(persistedFile, 'utf8')).not.toContain(projB);
        }

        // Async workspace file/git routes recognize session-scoped projB
        const filesRes = await fetch(`${started.url}/v1/workspaces/files?workspacePath=${encodeURIComponent(projB)}`);
        expect(filesRes.status).toBe(200);
        const filesJson = (await filesRes.json()) as { ok: boolean; files: Array<{ name: string }> };
        expect(filesJson.ok).toBe(true);
        expect(filesJson.files.some((f) => f.name === 'hello.txt')).toBe(true);

        const loadedA = await sendRpc(4, 'session/load', { sessionId: sidA });
        expect((loadedA.result as { cwd?: string })?.cwd).toBe(projA);

        // Missing, relative, root, or protected cwd must return -32602
        const missing = await sendRpc(5, 'session/new', { cwd: join(projB, 'missing-dir-xyz') });
        expect((missing.error as { code?: number })?.code).toBe(-32602);
        const protectedErr = await sendRpc(6, 'session/new', { cwd: homeB });
        expect((protectedErr.error as { code?: number })?.code).toBe(-32602);
        const relErr = await sendRpc(7, 'session/new', { cwd: 'relative/path' });
        expect((relErr.error as { code?: number })?.code).toBe(-32602);
        const rootErr = await sendRpc(8, 'session/new', { cwd: parse(projB).root });
        expect((rootErr.error as { code?: number })?.code).toBe(-32602);
      } finally {
        rl.close();
        child.kill();
      }
    } finally {
      await hub.shutdown();
    }
  });

  it('redacts raw private memory bodies in ACP bridge and standalone OsmatAcpServer using GET /v1/memory', async () => {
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

    const hub: OsmatServerHandle = createOsmatServer({
      port: 0, dataDir: homeDir, workspaceDir: projDir, skipAdbProbe: true, streamTurnOverride: makeMemoryStreamTurn(),
    });
    const started = await hub.start(0, '127.0.0.1');
    try {
      writeLocalHubRuntimeFile(homeDir, { url: started.url, pid: process.pid, version: '2.10.7' });
      const scriptPath = join(bridgeDir, 'index.mjs');
      writeFileSync(scriptPath, buildOsmatAcpBridgeScript('2.10.7', homeDir), 'utf8');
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
          expect(JSON.stringify(u)).not.toContain(secretBody);
          const text = ((u.params as { update?: { content?: Array<{ content?: { text?: string } }> } }).update?.content?.[0]?.content?.text) ?? '';
          const parsed = JSON.parse(text) as { redacted?: boolean; name?: string; summary?: string; view?: string };
          expect(parsed.redacted).toBe(true);
          expect(parsed.name).toBe('MEMORY.md');
          expect(parsed.summary).toBeTruthy();
          expect(parsed.view).toBe('GET /v1/memory');
        }

        const histItems = (hist.result as { items: Array<{ role: string; text: string }> }).items.filter((i) => i.role === 'tool');
        expect(histItems.length).toBeGreaterThanOrEqual(2);
        for (const item of histItems) {
          expect(item.text).not.toContain(secretBody);
          const parsed = JSON.parse(item.text) as { redacted?: boolean; name?: string; view?: string };
          expect(parsed.redacted).toBe(true);
          expect(parsed.name).toBe('MEMORY.md');
          expect(parsed.view).toBe('GET /v1/memory');
        }
      } finally {
        rl.close();
        child.kill();
      }
    } finally {
      await hub.shutdown();
    }

    turn = 0;
    const standaloneHome = makeTempDir('osmat-standalone-redact-');
    const acp = new OsmatAcpServer(DEFAULT_DIY_PROFILE, { dataDir: standaloneHome, streamTurn: makeMemoryStreamTurn() });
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
      expect(parsed.view).toBe('GET /v1/memory');
    }
  });

  it('bootstraps isolated MEMORY.md, USER.md, skills, AGENTS.md, and .Osmat/mcp.json per (dataDir, cwd) in standalone acp-server', async () => {
    const home1 = makeTempDir('osmat-acp-home1-');
    const home2 = makeTempDir('osmat-acp-home2-');
    const proj1 = makeTempDir('osmat-acp-proj1-');
    const proj2 = makeTempDir('osmat-acp-proj2-');

    mkdirSync(join(home1, 'memory'), { recursive: true });
    mkdirSync(join(home1, 'skills'), { recursive: true });
    mkdirSync(join(proj1, '.Osmat'), { recursive: true });
    writeFileSync(join(home1, 'memory', 'MEMORY.md'), 'Home1MemAlpha\n', 'utf8');
    writeFileSync(join(home1, 'memory', 'USER.md'), 'User1PrefAlpha\n', 'utf8');
    writeFileSync(join(home1, 'skills', 'alpha-skill.md'), '---\nid: alpha-skill\nname: Alpha Skill\nsummary: Alpha playbook\n---\n# Alpha\nUse alpha flow.\n', 'utf8');
    writeFileSync(join(home1, 'mcp.json'), JSON.stringify({ mcpServers: { home1Mcp: { url: 'https://home1.example.test/mcp' } } }), 'utf8');
    writeFileSync(join(proj1, 'AGENTS.md'), '# Project 1 Rules\nProj1RuleAlpha\n', 'utf8');
    writeFileSync(join(proj1, '.Osmat', 'mcp.json'), JSON.stringify({ mcpServers: { proj1Mcp: { url: 'https://proj1.example.test/mcp' } } }), 'utf8');
    approveProjectMcpConfig(proj1, home1);

    mkdirSync(join(home2, 'memory'), { recursive: true });
    mkdirSync(join(home2, 'skills'), { recursive: true });
    mkdirSync(join(proj2, '.Osmat'), { recursive: true });
    writeFileSync(join(home2, 'memory', 'MEMORY.md'), 'Home2MemBeta\n', 'utf8');
    writeFileSync(join(home2, 'memory', 'USER.md'), 'User2PrefBeta\n', 'utf8');
    writeFileSync(join(home2, 'skills', 'beta-skill.md'), '---\nid: beta-skill\nname: Beta Skill\nsummary: Beta playbook\n---\n# Beta\nUse beta flow.\n', 'utf8');
    writeFileSync(join(home2, 'mcp.json'), JSON.stringify({ mcpServers: { home2Mcp: { url: 'https://home2.example.test/mcp' } } }), 'utf8');
    writeFileSync(join(proj2, 'AGENTS.md'), '# Project 2 Rules\nProj2RuleBeta\n', 'utf8');
    writeFileSync(join(proj2, '.Osmat', 'mcp.json'), JSON.stringify({ mcpServers: { proj2Mcp: { url: 'https://proj2.example.test/mcp' } } }), 'utf8');
    approveProjectMcpConfig(proj2, home2);

    const captured1: WireTurnRequest[] = [];
    const captured2: WireTurnRequest[] = [];
    let turn1 = 0;
    let turn2 = 0;
    const acp1 = new OsmatAcpServer(DEFAULT_DIY_PROFILE, {
      dataDir: home1,
      streamTurn: async (req) => {
        captured1.push(req);
        turn1 += 1;
        if (turn1 === 1) {
          return {
            ok: true, protocolUsed: 'openai-responses', stopReason: 'tool_use', text: '', thinking: '',
            toolCalls: [
              { id: 'm1', name: 'memory_manage', input: { action: 'add', target: 'MEMORY.md', content: 'PersistedInHome1' } },
              { id: 'ts1', name: 'tool_search', input: { query: 'local_mcp' } },
            ],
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
      dataDir: home2,
      streamTurn: async (req) => {
        captured2.push(req);
        turn2 += 1;
        if (turn2 === 1) {
          return {
            ok: true, protocolUsed: 'openai-responses', stopReason: 'tool_use', text: '', thinking: '',
            toolCalls: [{ id: 'ts2', name: 'tool_search', input: { query: 'local_mcp' } }],
            resolvedModel: TEST_MODEL.id, resolvedProvider: 'openai', ttftMs: 1,
            usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        }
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

    const mcp1 = captured1[1]!.tools.find((t) => t.name === 'local_mcp');
    const mcp2 = captured2[1]!.tools.find((t) => t.name === 'local_mcp');
    const servers1 = ((mcp1?.inputSchema as { properties?: { server?: { enum?: string[] } } })?.properties?.server?.enum) ?? [];
    const servers2 = ((mcp2?.inputSchema as { properties?: { server?: { enum?: string[] } } })?.properties?.server?.enum) ?? [];
    expect(servers1).toEqual(['home1Mcp', 'proj1Mcp']);
    expect(servers2).toEqual(['home2Mcp', 'proj2Mcp']);

    expect(readFileSync(join(home1, 'memory', 'MEMORY.md'), 'utf8')).toContain('PersistedInHome1');
    expect(readFileSync(join(home2, 'memory', 'MEMORY.md'), 'utf8')).not.toContain('PersistedInHome1');
  });

  it('redacts nested codemode memory payloads and >600-char truncated JSON memory previews without false positives', () => {
    const secret = 'TOP_SECRET_MEMORY_TOKEN_7744';

    // 1. Nested codemode object payload ({ ok: true, result: { target: 'MEMORY.md', ... } })
    const nestedCodemode = JSON.stringify({
      ok: true,
      result: { ok: true, action: 'read', target: 'MEMORY.md', entries: [secret] },
    });
    const nestedOut = formatToolContentForAcp('codemode', nestedCodemode);
    expect(nestedOut).not.toContain(secret);
    const nestedParsed = JSON.parse(nestedOut) as { redacted?: boolean; name?: string; view?: string };
    expect(nestedParsed.redacted).toBe(true);
    expect(nestedParsed.name).toBe('MEMORY.md');
    expect(nestedParsed.view).toBe('GET /v1/memory');

    // 2. Real QuickJS codemode wrapper ({ ok: true, finalOutput: "{\"target\":\"USER.md\",...}" })
    const stringifiedCodemode = JSON.stringify({
      ok: true,
      engine: 'quickjs-wasi',
      finalOutput: JSON.stringify({ ok: true, action: 'read', target: 'USER.md', entries: [secret] }),
      consoleLogs: [],
      journalCount: 1,
    });
    const stringifiedOut = formatToolContentForAcp('codemode', stringifiedCodemode);
    expect(stringifiedOut).not.toContain(secret);
    expect((JSON.parse(stringifiedOut) as { name?: string; redacted?: boolean }).name).toBe('USER.md');

    // 3. >600-char truncated JSON preview (agent-loop.ts outputPreview.slice(0, 600))
    const truncated600 = JSON.stringify({
      ok: true,
      action: 'read',
      target: 'MEMORY.md',
      entries: [`${secret}_${'x'.repeat(700)}`],
    }).slice(0, 600);
    expect(truncated600.length).toBe(600);
    expect(isMemoryBearingPayload(truncated600)).toBe(true);
    const truncOut = formatToolContentForAcp('codemode', truncated600);
    expect(truncOut).not.toContain(secret);
    const truncParsed = JSON.parse(truncOut) as { redacted?: boolean; name?: string; view?: string };
    expect(truncParsed.redacted).toBe(true);
    expect(truncParsed.name).toBe('MEMORY.md');
    expect(truncParsed.view).toBe('GET /v1/memory');

    // 4. Deeply nested array (> depth 4) with residual memoryBody/target markers must still redact
    const deepArrayPayload = JSON.stringify([[[[[{ memoryBody: secret }]]]]]);
    expect(isMemoryBearingPayload(deepArrayPayload)).toBe(true);
    const deepArrayOut = formatToolContentForAcp('codemode', deepArrayPayload);
    expect(deepArrayOut).not.toContain(secret);
    expect((JSON.parse(deepArrayOut) as { redacted?: boolean; view?: string })).toMatchObject({
      redacted: true,
      view: 'GET /v1/memory',
    });
    const deepInputRedacted = redactMemoryToolInput('codemode', [[[[[{ memoryBody: secret }]]]]]) as { redacted?: boolean };
    expect(deepInputRedacted.redacted).toBe(true);

    // 5. Top-level stringified JSON (1x and > depth 4 multi-wrapped) must redact without leaking
    const topLevelStringified = JSON.stringify(
      JSON.stringify({ ok: true, action: 'read', target: 'USER.md', memoryBody: secret }),
    );
    expect(isMemoryBearingPayload(topLevelStringified)).toBe(true);
    const topStrOut = formatToolContentForAcp('codemode', topLevelStringified);
    expect(topStrOut).not.toContain(secret);
    expect((JSON.parse(topStrOut) as { redacted?: boolean; name?: string; view?: string })).toMatchObject({
      redacted: true,
      name: 'USER.md',
      view: 'GET /v1/memory',
    });
    const topInputRedacted = redactMemoryToolInput(
      'codemode',
      JSON.stringify({ ok: true, target: 'MEMORY.md', memoryBody: secret }),
    ) as { redacted?: boolean; name?: string };
    expect(topInputRedacted).toMatchObject({ redacted: true, name: 'MEMORY.md' });

    const deepStringWrapped = JSON.stringify(
      JSON.stringify(JSON.stringify(JSON.stringify(JSON.stringify(JSON.stringify({ target: 'MEMORY.md', memoryBody: secret }))))),
    );
    expect(isMemoryBearingPayload(deepStringWrapped)).toBe(true);
    const deepStrOut = formatToolContentForAcp('codemode', deepStringWrapped);
    expect(deepStrOut).not.toContain(secret);
    expect((JSON.parse(deepStrOut) as { redacted?: boolean; name?: string })).toMatchObject({
      redacted: true,
      name: 'MEMORY.md',
    });

    // 6. Already-redacted envelopes, deep non-memory arrays, and normal string-wrapped text pass through unchanged
    expect(formatToolContentForAcp('codemode', truncOut)).toBe(truncOut);
    const normalJson = JSON.stringify({ ok: true, files: ['README.md'], note: 'See MEMORY.md docs for details.' });
    expect(isMemoryBearingPayload(normalJson)).toBe(false);
    expect(formatToolContentForAcp('read_file', normalJson)).toBe(normalJson);
    const deepBenignArray = JSON.stringify([[[[[{ ok: true, note: 'See MEMORY.md docs for details.' }]]]]]);
    expect(isMemoryBearingPayload(deepBenignArray)).toBe(false);
    expect(formatToolContentForAcp('read_file', deepBenignArray)).toBe(deepBenignArray);
    const benignStringWrapped = JSON.stringify('See MEMORY.md docs for details.');
    expect(isMemoryBearingPayload(benignStringWrapped)).toBe(false);
    expect(formatToolContentForAcp('read_file', benignStringWrapped)).toBe(benignStringWrapped);
  });

  it('enforces strict OSMAT_HOME fail-fast isolation, same-origin token binding, and stdin-close run abort in ACP bridge', async () => {
    const defaultHome = makeTempDir('osmat-default-home-');
    const offlineHome = makeTempDir('osmat-offline-home-');
    const tokenHome = makeTempDir('osmat-token-home-');
    const bridgeDir = makeTempDir('osmat-iso-bridge-');

    const seenHeaders: Array<string | undefined> = [];
    const abortedRunIds: string[] = [];
    const bridgeSecret = 'BRIDGE_CODEMODE_SECRET_5522';
    const nestedToolPreview = JSON.stringify({
      ok: true,
      result: { ok: true, action: 'read', target: 'MEMORY.md', entries: [bridgeSecret] },
    });
    const truncatedToolPreview = JSON.stringify({
      ok: true,
      action: 'read',
      target: 'USER.md',
      entries: [`${bridgeSecret}_${'z'.repeat(700)}`],
    }).slice(0, 600);
    const deepArrayToolPreview = JSON.stringify([[[[[{ memoryBody: bridgeSecret }]]]]]);
    const topLevelStringToolPreview = JSON.stringify(
      JSON.stringify({ ok: true, target: 'MEMORY.md', memoryBody: bridgeSecret }),
    );
    const mockServer = createServer((req, res) => {
      seenHeaders.push(typeof req.headers['x-osmat-token'] === 'string' ? req.headers['x-osmat-token'] : undefined);
      if (req.url === '/v1/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, version: '2.10.7' }));
        return;
      }
      if (req.url === '/v1/runs/stream' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'x-osmat-run-id': 'run_bridge_abort_1' });
        res.write(`event: tool_end\ndata: ${JSON.stringify({ toolCallId: 'tc_cm', toolName: 'codemode', outputPreview: nestedToolPreview })}\n\n`);
        res.write(`event: tool_end\ndata: ${JSON.stringify({ toolCallId: 'tc_tr', toolName: 'codemode', outputPreview: truncatedToolPreview })}\n\n`);
        res.write(`event: tool_end\ndata: ${JSON.stringify({ toolCallId: 'tc_deep', toolName: 'codemode', outputPreview: deepArrayToolPreview })}\n\n`);
        res.write(`event: tool_end\ndata: ${JSON.stringify({ toolCallId: 'tc_str', toolName: 'codemode', outputPreview: topLevelStringToolPreview })}\n\n`);
        res.write('event: text_delta\ndata: {"delta":"working"}\n\n');
        return;
      }
      if (req.url === '/v1/runs/run_bridge_abort_1/abort' && req.method === 'POST') {
        abortedRunIds.push('run_bridge_abort_1');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const port = (mockServer.address() as { port: number }).port;
    const mockUrl = `http://127.0.0.1:${port}`;

    try {
      // defaultHome has a live hub, but offlineHome does NOT
      writeLocalHubRuntimeFile(defaultHome, { url: mockUrl, pid: process.pid, version: '2.10.7', token: 'default-tok' });
      const scriptPath = join(bridgeDir, 'index.mjs');
      writeFileSync(scriptPath, buildOsmatAcpBridgeScript('2.10.7', defaultHome), 'utf8');

      const spawnBridge = (env: Record<string, string>) => {
        const child = spawn(process.execPath, [scriptPath], {
          env: { ...process.env, OSMAT_HOME: '', OSMAT_DATA_DIR: '', OSMAT_LOCAL_HUB_URL: '', OSMAT_LOCAL_HUB_TOKEN: '', ...env },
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
        const waitForLine = async (pred: (m: Record<string, unknown>) => boolean, label: string) => {
          const deadline = Date.now() + 5_000;
          while (Date.now() < deadline) {
            const hit = lines.find(pred);
            if (hit) return hit;
            await new Promise<void>((resolveWait) => {
              const t = setTimeout(resolveWait, 30);
              waiters.push(() => { clearTimeout(t); resolveWait(); });
            });
          }
          throw new Error(`Timed out waiting for bridge message: ${label}`);
        };
        const sendRpc = async (id: number, method: string, params: Record<string, unknown> = {}) => {
          child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
          return waitForLine((m) => m.id === id, `id=${id} (${method})`);
        };
        return { child, rl, lines, waitForLine, sendRpc };
      };

      // 1. Explicit offline OSMAT_HOME must fail fast with osmat_hub_offline (zero fallback to defaultHome)
      const offlineBridge = spawnBridge({ OSMAT_HOME: offlineHome });
      try {
        const probe = await offlineBridge.sendRpc(1, 'agenthub/probe');
        expect(probe.result).toMatchObject({ available: false, error: 'osmat_hub_offline' });
        expect(seenHeaders.length).toBe(0);
      } finally {
        offlineBridge.rl.close();
        offlineBridge.child.kill();
      }

      // 2. OSMAT_LOCAL_HUB_URL without token must NOT attach token from a different-origin runtime file
      writeLocalHubRuntimeFile(tokenHome, { url: 'http://127.0.0.1:1', pid: process.pid, version: '2.10.7', token: 'wrong-origin-tok' });
      const diffOriginBridge = spawnBridge({ OSMAT_HOME: tokenHome, OSMAT_LOCAL_HUB_URL: mockUrl });
      try {
        const probe = await diffOriginBridge.sendRpc(1, 'agenthub/probe');
        expect((probe.result as { available?: boolean })?.available).toBe(true);
        expect(seenHeaders.at(-1)).toBeUndefined();
      } finally {
        diffOriginBridge.rl.close();
        diffOriginBridge.child.kill();
      }

      // 3. Same-origin runtime file token IS attached when OSMAT_LOCAL_HUB_URL matches origin
      writeLocalHubRuntimeFile(tokenHome, { url: mockUrl, pid: process.pid, version: '2.10.7', token: 'same-origin-tok' });
      const sameOriginBridge = spawnBridge({ OSMAT_HOME: tokenHome, OSMAT_LOCAL_HUB_URL: mockUrl });
      try {
        const probe = await sameOriginBridge.sendRpc(1, 'agenthub/probe');
        expect((probe.result as { available?: boolean })?.available).toBe(true);
        expect(seenHeaders.at(-1)).toBe('same-origin-tok');

        // 4. Verify bridge redacts nested codemode & >600-char truncated JSON, and closing stdin aborts the active run
        sameOriginBridge.child.stdin!.write(
          `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 'osmat_s1', prompt: 'run long' } })}\n`,
        );
        await sameOriginBridge.waitForLine(
          (m) => m.method === 'session/update' && (m.params as { update?: { sessionUpdate?: string } })?.update?.sessionUpdate === 'agent_message_chunk',
          'agent_message_chunk',
        );
        const toolUpdates = sameOriginBridge.lines.filter(
          (m) => m.method === 'session/update' && (m.params as { update?: { sessionUpdate?: string } })?.update?.sessionUpdate === 'tool_call_update',
        );
        expect(toolUpdates.length).toBe(4);
        for (const u of toolUpdates) {
          expect(JSON.stringify(u)).not.toContain(bridgeSecret);
          const text = ((u.params as { update?: { content?: Array<{ content?: { text?: string } }> } }).update?.content?.[0]?.content?.text) ?? '';
          const parsed = JSON.parse(text) as { redacted?: boolean; view?: string };
          expect(parsed.redacted).toBe(true);
          expect(parsed.view).toBe('GET /v1/memory');
        }
        sameOriginBridge.child.stdin!.end();
        const deadline = Date.now() + 4_000;
        while (Date.now() < deadline && abortedRunIds.length === 0) {
          await new Promise((r) => setTimeout(r, 30));
        }
        expect(abortedRunIds).toEqual(['run_bridge_abort_1']);
      } finally {
        sameOriginBridge.rl.close();
        sameOriginBridge.child.kill();
      }
    } finally {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }
  });

  it('layers project .Osmat/skills in bootstrapScopedAgentContext without persisting them to global home', () => {
    const homeA = makeTempDir('osmat-skill-home-');
    const projA = makeTempDir('osmat-skill-proj-');
    mkdirSync(join(homeA, 'skills'), { recursive: true });
    mkdirSync(join(projA, '.Osmat', 'skills'), { recursive: true });
    writeFileSync(
      join(homeA, 'skills', 'global-only.md'),
      '---\nid: global-only\nname: Global Only\nsummary: Global skill\n---\nGlobal body\n',
      'utf8',
    );
    writeFileSync(
      join(projA, '.Osmat', 'skills', 'proj-a-skill.md'),
      '---\nid: proj-a-skill\nname: Proj A Skill\nsummary: Project A skill\n---\nProject A body\n',
      'utf8',
    );

    const ctx = bootstrapScopedAgentContext({ osmatHomeDir: homeA, workspaceDir: projA });
    const listed = ctx.skillsRegistry.list();
    const projSkill = listed.find((s) => s.id === 'proj-a-skill');
    expect(projSkill?.source).toBe('project');
    expect(ctx.skillsRegistry.view('proj-a-skill')?.content).toContain('Project A body');
    expect(listed.some((s) => s.id === 'global-only' && s.source === 'global')).toBe(true);

    // Project-scoped skills are read-only via global skill_manage mutations
    expect(ctx.skillsRegistry.create({ id: 'proj-a-skill', name: 'Proj A Skill', summary: 'x', content: 'y' }).ok).toBe(false);
    expect(ctx.skillsRegistry.patch('proj-a-skill', { summary: 'hack' }).ok).toBe(false);
    expect(ctx.skillsRegistry.toggle('proj-a-skill', false).ok).toBe(false);
    expect(ctx.skillsRegistry.delete('proj-a-skill').ok).toBe(false);

    // persistSkills() must never write project skills into global homeA/skills/
    ctx.persistSkills();
    expect(existsSync(join(homeA, 'skills', 'proj-a-skill.md'))).toBe(false);
    expect(existsSync(join(homeA, 'skills', 'global-only.md'))).toBe(true);

    // refreshDiskSkills() picks up newly added project skills
    writeFileSync(
      join(projA, '.Osmat', 'skills', 'proj-a-dynamic.md'),
      '---\nid: proj-a-dynamic\nname: Proj A Dynamic\nsummary: Dynamic project skill\n---\nDynamic body\n',
      'utf8',
    );
    ctx.refreshDiskSkills();
    expect(ctx.skillsRegistry.view('proj-a-dynamic')?.source).toBe('project');
  });

  it('binds ArbiterWorkspaceOps to createServerHostToolHandlers and disposes active runs & MCP pool on CLI close', async () => {
    const homeDir = makeTempDir('osmat-arbiter-home-');
    const projDir = makeTempDir('osmat-arbiter-proj-');
    writeFileSync(join(projDir, 'sample.ts'), 'export function helloWorld() { return 1; }\n', 'utf8');

    const baseWs = new NodeWorkspaceOperations(projDir, { dataDir: homeDir });
    const arbiter = new RepoArbiter();
    const arbiterWs = new ArbiterWorkspaceOps(baseWs, { arbiter, runId: 'run-1', repoKey: projDir });
    const handlers = createServerHostToolHandlers({ workspace: arbiterWs });
    const globRes = await handlers.globFiles!({ pattern: '**/*.ts' });
    expect(globRes.files).toContain('sample.ts');
    const outlineRes = await handlers.codeOutline!({ path: 'sample.ts' });
    expect(outlineRes.ok).toBe(true);

    // Verify attachAcpStdioServer disposes server (aborting active runs & disposing MCP pool) on stdin close
    let aborted = false;
    let promptStartedResolve: (() => void) | null = null;
    const promptStarted = new Promise<void>((resolve) => { promptStartedResolve = resolve; });
    const acp = new OsmatAcpServer(DEFAULT_DIY_PROFILE, {
      dataDir: homeDir,
      streamTurn: async (req) => {
        promptStartedResolve?.();
        await new Promise<void>((resolve) => {
          if (req.signal?.aborted) { aborted = true; resolve(); return; }
          req.signal?.addEventListener('abort', () => { aborted = true; resolve(); }, { once: true });
        });
        return {
          ok: false, protocolUsed: 'openai-responses', stopReason: 'error', text: '', thinking: '', toolCalls: [],
          resolvedModel: TEST_MODEL.id, resolvedProvider: 'openai', ttftMs: 1, errorMessage: 'aborted',
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });
    const input = new PassThrough();
    const output = new PassThrough();
    const outChunks: string[] = [];
    output.on('data', (c: Buffer) => outChunks.push(c.toString('utf8')));
    const rl = attachAcpStdioServer(acp, input, output);
    try {
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: projDir } })}\n`);
      const deadline = Date.now() + 3_000;
      let sid = '';
      while (Date.now() < deadline && !sid) {
        const joined = outChunks.join('');
        const firstLine = joined.split('\n').find((l) => l.trim());
        if (firstLine) sid = (JSON.parse(firstLine) as { result?: { sessionId?: string } }).result?.sessionId ?? '';
        if (!sid) await new Promise((r) => setTimeout(r, 20));
      }
      expect(sid).toBeTruthy();
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: sid, prompt: 'hang' } })}\n`);
      await promptStarted;
      input.end();
      const abortDeadline = Date.now() + 3_000;
      while (Date.now() < abortDeadline && !aborted) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(aborted).toBe(true);
    } finally {
      rl.close();
    }
  });
});

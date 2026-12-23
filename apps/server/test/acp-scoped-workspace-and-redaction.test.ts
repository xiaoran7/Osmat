import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelDescriptor, WireTurnRequest, WireTurnResult } from '@osmat/protocol';
import { DEFAULT_DIY_PROFILE } from '@osmat/plugins';
import { OsmatAcpServer } from '../src/acp-server.js';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { disposeLocalMcpPool } from '../src/mcp-client.js';
import { buildOsmatAcpBridgeScript, writeLocalHubRuntimeFile } from '../src/osmat-acp-plugin-bridge.js';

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

    mkdirSync(join(home2, 'memory'), { recursive: true });
    mkdirSync(join(home2, 'skills'), { recursive: true });
    mkdirSync(join(proj2, '.Osmat'), { recursive: true });
    writeFileSync(join(home2, 'memory', 'MEMORY.md'), 'Home2MemBeta\n', 'utf8');
    writeFileSync(join(home2, 'memory', 'USER.md'), 'User2PrefBeta\n', 'utf8');
    writeFileSync(join(home2, 'skills', 'beta-skill.md'), '---\nid: beta-skill\nname: Beta Skill\nsummary: Beta playbook\n---\n# Beta\nUse beta flow.\n', 'utf8');
    writeFileSync(join(home2, 'mcp.json'), JSON.stringify({ mcpServers: { home2Mcp: { url: 'https://home2.example.test/mcp' } } }), 'utf8');
    writeFileSync(join(proj2, 'AGENTS.md'), '# Project 2 Rules\nProj2RuleBeta\n', 'utf8');
    writeFileSync(join(proj2, '.Osmat', 'mcp.json'), JSON.stringify({ mcpServers: { proj2Mcp: { url: 'https://proj2.example.test/mcp' } } }), 'utf8');

    const captured1: WireTurnRequest[] = [];
    const captured2: WireTurnRequest[] = [];
    let turn1 = 0;
    const acp1 = new OsmatAcpServer(DEFAULT_DIY_PROFILE, {
      dataDir: home1,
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
      dataDir: home2,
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

    expect(readFileSync(join(home1, 'memory', 'MEMORY.md'), 'utf8')).toContain('PersistedInHome1');
    expect(readFileSync(join(home2, 'memory', 'MEMORY.md'), 'utf8')).not.toContain('PersistedInHome1');
  });
});

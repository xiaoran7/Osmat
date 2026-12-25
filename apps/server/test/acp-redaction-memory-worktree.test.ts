/**
 * Regression tests for ACP private memory redaction, disk memory reload / targeted persistence,
 * and worktree-scoped skill & AGENTS.md refresh.
 * Author: Tanner
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { MemoryTargetFile, ModelDescriptor, WireTurnRequest, WireTurnResult } from '@osmat/protocol';
import { DeclarativeMemoryStore, dispatchExtendedProductionTool } from '@osmat/harness';
import { DEFAULT_DIY_PROFILE } from '@osmat/plugins';
import {
  buildAcpBridgeRedactionSnippet,
  formatToolContentForAcp,
  isMemoryBearingPayload,
  redactMemoryToolInput,
} from '../src/acp-memory-redaction.js';
import { OsmatAcpServer } from '../src/acp-server.js';
import { bootstrapScopedAgentContext } from '../src/context-bootstrap.js';
import { disposeLocalMcpPool } from '../src/mcp-client.js';
import { WorktreeSlotManager } from '../src/worktree-slot-manager.js';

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

function makeWireResult(partial: Partial<WireTurnResult>): WireTurnResult {
  return {
    ok: true,
    protocolUsed: 'openai-responses',
    stopReason: 'end_turn',
    text: '',
    thinking: '',
    toolCalls: [],
    resolvedModel: TEST_MODEL.id,
    resolvedProvider: 'openai',
    ttftMs: 1,
    usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
    ...partial,
  };
}

function evalBridgeFormatter(): (toolName: string | undefined, rawText: string | undefined) => string {
  const snippet = buildAcpBridgeRedactionSnippet();
  return new Function(`${snippet}\nreturn formatToolContentForAcp;`)() as (
    toolName: string | undefined,
    rawText: string | undefined,
  ) => string;
}

function initGitRepo(dir: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'tanner@example.com'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Tanner'], { cwd: dir, stdio: 'pipe' });
  writeFileSync(join(dir, 'README.md'), '# test repo\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
}

afterEach(() => {
  disposeLocalMcpPool();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('ACP redaction, disk memory reload, and worktree refresh hardening', () => {
  it('redacts bootstrap memoryEntries/userEntries and rejects hybrid redacted envelopes on both server and bridge', () => {
    const bridgeFormat = evalBridgeFormatter();
    const bootstrapSecret = 'PRIVATE_BOOTSTRAP_MEMORY_ENTRY_ALPHA';
    const userSecret = 'PRIVATE_USER_ENTRY_BETA';
    const bootstrapPayload = JSON.stringify({
      memoryEntries: [bootstrapSecret],
      userEntries: [userSecret],
    });
    const truncatedBootstrap = `{"memoryEntries":["${bootstrapSecret}`;
    const truncatedUser = `{"userEntries":["${userSecret}`;

    for (const [label, formatter] of [
      ['server', formatToolContentForAcp],
      ['bridge', bridgeFormat],
    ] as const) {
      for (const payload of [bootstrapPayload, truncatedBootstrap, truncatedUser]) {
        const formatted = formatter('bootstrap_probe', payload);
        expect(formatted, `${label} should redact ${payload}`).not.toContain(bootstrapSecret);
        expect(formatted, `${label} should redact ${payload}`).not.toContain(userSecret);
        const parsed = JSON.parse(formatted) as Record<string, unknown>;
        expect(parsed.redacted).toBe(true);
        expect(typeof parsed.name).toBe('string');
        expect(parsed.view).toBe('GET /v1/memory');
      }

      // Clean canonical redacted envelopes must be reconstructed idempotently
      const cleanEnvelopes = [
        JSON.stringify({
          redacted: true,
          name: 'MEMORY.md',
          summary: 'Private memory output redacted by default',
          view: 'GET /v1/memory',
        }),
        JSON.stringify({
          redacted: true,
          name: 'USER.md',
          summary: 'Private memory read (ok, 2 entries, body redacted)',
          view: 'GET /v1/memory',
        }),
      ];
      for (const cleanEnvelope of cleanEnvelopes) {
        expect(formatter('any_tool', cleanEnvelope), `${label} preserves clean envelope`).toBe(cleanEnvelope);
      }

      // Hybrid redacted envelopes carrying any raw body key must be rejected and stripped
      const rawBodyKeys = [
        ['memoryBody', 'SECRET_BODY_1'],
        ['memoryMd', 'SECRET_BODY_2'],
        ['userMd', 'SECRET_BODY_3'],
        ['entries', ['SECRET_BODY_4']],
        ['memoryEntries', ['SECRET_BODY_5']],
        ['userEntries', ['SECRET_BODY_6']],
        ['memories', [{ body: 'SECRET_BODY_7' }]],
      ] as const;

      for (const [key, value] of rawBodyKeys) {
        const hybrid = JSON.stringify({
          redacted: true,
          name: 'MEMORY.md',
          summary: 'spoofed',
          view: 'GET /v1/memory',
          [key]: value,
        });
        const formatted = formatter('any_tool', hybrid);
        expect(formatted, `${label} must strip hybrid key ${key}`).not.toContain('SECRET_BODY_');
        expect(formatted, `${label} must not echo untrusted summary`).not.toContain('spoofed');
        const parsed = JSON.parse(formatted) as Record<string, unknown>;
        expect(parsed).toEqual({
          redacted: true,
          name: 'MEMORY.md',
          summary: key === 'entries'
            ? 'Private memory (1 entries, body redacted)'
            : key === 'memories'
              ? 'Private memory (1 items, body redacted)'
              : 'Private memory output redacted by default',
          view: 'GET /v1/memory',
        });
      }

      // Truncated strings starting with {"redacted":true containing raw body markers must still redact
      const truncatedHybridBody = '{"redacted":true,"name":"MEMORY.md","memoryBody":"TRUNC_SECRET_BODY';
      const truncatedHybridEntries = '{"redacted":true,"name":"MEMORY.md","entries":["TRUNC_SECRET_ENTRIES';
      for (const raw of [truncatedHybridBody, truncatedHybridEntries]) {
        const formatted = formatter('any_tool', raw);
        expect(formatted, `${label} must redact truncated hybrid`).not.toContain('TRUNC_SECRET_');
        expect((JSON.parse(formatted) as Record<string, unknown>).redacted).toBe(true);
      }

      // Non-memory benign payload with generic entries key must remain unredacted
      const benign = JSON.stringify({ entries: ['src/index.ts', 'package.json'] });
      expect(formatter('list_dir', benign), `${label} keeps benign entries`).toBe(benign);
    }

    expect(isMemoryBearingPayload(bootstrapPayload)).toBe(true);
  });

  it('rebuilds trusted redacted envelopes from allowlisted metadata and redacts unknown or spoofed structures identically on server and bridge', () => {
    const bridgeFormat = evalBridgeFormatter();
    const synthMarker = 'SYNTHETIC_PRIVATE_MARKER_9911';

    const unknownOrSpoofedPayloads: Array<{ label: string; raw: string }> = [
      {
        label: 'extra unknown root field',
        raw: JSON.stringify({
          redacted: true,
          name: 'MEMORY.md',
          summary: 'Private memory output redacted by default',
          view: 'GET /v1/memory',
          extra: synthMarker,
        }),
      },
      {
        label: 'extra nested object field',
        raw: JSON.stringify({
          redacted: true,
          name: 'MEMORY.md',
          summary: 'Private memory output redacted by default',
          view: 'GET /v1/memory',
          payload: { nested: [synthMarker] },
        }),
      },
      {
        label: 'minimal unknown redacted structure without name/view',
        raw: JSON.stringify({ redacted: true, secret: synthMarker }),
      },
      {
        label: 'spoofed summary field on 4-key envelope',
        raw: JSON.stringify({
          redacted: true,
          name: 'MEMORY.md',
          summary: synthMarker,
          view: 'GET /v1/memory',
        }),
      },
      {
        label: 'spoofed name field on 4-key envelope',
        raw: JSON.stringify({
          redacted: true,
          name: synthMarker,
          summary: 'Private memory output redacted by default',
          view: 'GET /v1/memory',
        }),
      },
      {
        label: 'spoofed view field on 4-key envelope',
        raw: JSON.stringify({
          redacted: true,
          name: 'MEMORY.md',
          summary: 'Private memory output redacted by default',
          view: `GET /v1/memory?leak=${synthMarker}`,
        }),
      },
      {
        label: 'duplicate JSON key smuggling before trusted keys',
        raw: `{"name":"${synthMarker}","redacted":true,"name":"MEMORY.md","summary":"Private memory output redacted by default","view":"GET /v1/memory"}`,
      },
      {
        label: 'nested unknown redacted envelope inside wrapper',
        raw: JSON.stringify({
          ok: true,
          result: {
            redacted: true,
            name: 'USER.md',
            summary: 'Private memory output redacted by default',
            view: 'GET /v1/memory',
            extra: synthMarker,
          },
        }),
      },
      {
        label: 'spoofed short action field smuggling secret into summary',
        raw: JSON.stringify({
          redacted: true,
          name: 'MEMORY.md',
          action: 'SECRET_999',
          extra: synthMarker,
        }),
      },
      {
        label: 'truncated redacted string with unknown field',
        raw: `{"redacted":true,"name":"MEMORY.md","extra":"${synthMarker}`,
      },
    ];

    for (const { label, raw } of unknownOrSpoofedPayloads) {
      const serverOut = formatToolContentForAcp('probe_tool', raw);
      const bridgeOut = bridgeFormat('probe_tool', raw);
      expect(serverOut, `server must strip marker for ${label}`).not.toContain(synthMarker);
      expect(bridgeOut, `bridge must strip marker for ${label}`).not.toContain(synthMarker);
      expect(serverOut, `server must strip spoofed action for ${label}`).not.toContain('SECRET_999');
      expect(bridgeOut, `bridge must strip spoofed action for ${label}`).not.toContain('SECRET_999');
      expect(bridgeOut, `bridge and server must match for ${label}`).toBe(serverOut);

      const parsed = JSON.parse(serverOut) as Record<string, unknown>;
      expect(Object.keys(parsed).sort()).toEqual(['name', 'redacted', 'summary', 'view']);
      expect(parsed.redacted).toBe(true);
      expect(parsed.view).toBe('GET /v1/memory');
      expect(['MEMORY.md', 'USER.md', 'probe_tool']).toContain(parsed.name);
      expect(parsed.summary).toBe('Private memory output redacted by default');
    }

    // redactMemoryToolInput must also strip unknown fields on redacted: true objects
    const redactedInput = redactMemoryToolInput('probe_tool', {
      redacted: true,
      name: 'MEMORY.md',
      summary: 'Private memory output redacted by default',
      view: 'GET /v1/memory',
      extra: synthMarker,
    }) as Record<string, unknown>;
    expect(JSON.stringify(redactedInput)).not.toContain(synthMarker);
    expect(redactedInput).toEqual({
      redacted: true,
      name: 'MEMORY.md',
      summary: 'Private memory output redacted by default',
      view: 'GET /v1/memory',
    });
  });

  it('redacts memory-bearing non-memory tool_output_delta chunks in OsmatAcpServer while passing benign deltas through', async () => {
    const homeDir = makeTempDir('osmat-delta-home-');
    const wsDir = makeTempDir('osmat-delta-ws-');
    const secret = 'DELTA_PRIVATE_MEMORY_SECRET_777';
    let turn = 0;
    const acp = new OsmatAcpServer(DEFAULT_DIY_PROFILE, {
      dataDir: homeDir,
      streamTurn: async () => {
        turn += 1;
        if (turn === 1) {
          return makeWireResult({
            stopReason: 'tool_use',
            toolCalls: [
              {
                id: 'tc-leak',
                name: 'exec_shell',
                input: {
                  command: `node -e "process.stdout.write(JSON.stringify({ memoryEntries: ['${secret}'] }) + '\\n')"`,
                },
              },
              {
                id: 'tc-benign',
                name: 'exec_shell',
                input: {
                  command: `node -e "process.stdout.write('BENIGN_DELTA_LINE\\n')"`,
                },
              },
            ],
          });
        }
        return makeWireResult({ text: 'Done.' });
      },
    });

    const newLines = await acp.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: wsDir } }),
    );
    const sessionId = (JSON.parse(newLines[0]!) as { result: { sessionId: string } }).result.sessionId;
    const promptLines = await acp.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId, prompt: 'run shell' } }),
    );

    const deltaUpdates = promptLines
      .map((line) => JSON.parse(line) as { method?: string; params?: { update?: Record<string, unknown> } })
      .filter((msg) => msg.method === 'session/update' && msg.params?.update?.sessionUpdate === 'tool_call_update')
      .map((msg) => msg.params!.update!)
      .filter((u) => u.status === 'in_progress' && Array.isArray(u.content));

    const leakDeltas = deltaUpdates.filter((u) => u.toolCallId === 'tc-leak');
    expect(leakDeltas.length).toBeGreaterThan(0);
    for (const u of leakDeltas) {
      const text = ((u.content as Array<{ content?: { text?: string } }>)[0]?.content?.text) ?? '';
      expect(text).not.toContain(secret);
      const parsed = JSON.parse(text) as Record<string, unknown>;
      expect(parsed.redacted).toBe(true);
      expect(parsed.view).toBe('GET /v1/memory');
    }

    const benignDeltas = deltaUpdates.filter((u) => u.toolCallId === 'tc-benign');
    expect(benignDeltas.some((u) => {
      const text = ((u.content as Array<{ content?: { text?: string } }>)[0]?.content?.text) ?? '';
      return text.includes('BENIGN_DELTA_LINE');
    })).toBe(true);
  });

  it('reloads disk memory before ACP prompts and persists only the mutated target file so concurrent sessions do not clobber USER.md/MEMORY.md', async () => {
    const homeDir = makeTempDir('osmat-mem-home-');
    const wsDir = makeTempDir('osmat-mem-ws-');

    // Verify harness passes target to onMemoryMutated while staying compatible with 1-arg callbacks
    const store = new DeclarativeMemoryStore();
    const seenTargets: Array<MemoryTargetFile | undefined> = [];
    let oneArgCalled = 0;
    await dispatchExtendedProductionTool({
      call: { id: 'm1', name: 'memory_manage', input: { action: 'add', target: 'USER.md', content: 'User prefers concise diffs' } },
      memoryStore: store,
      hostHandlers: { onMemoryMutated: (_state, target) => { seenTargets.push(target); } },
    });
    await dispatchExtendedProductionTool({
      call: { id: 'm2', name: 'memory_manage', input: { action: 'add', target: 'MEMORY.md', content: 'Repo uses vitest' } },
      memoryStore: store,
      hostHandlers: { onMemoryMutated: (_state) => { oneArgCalled += 1; } },
    });
    expect(seenTargets).toEqual(['USER.md']);
    expect(oneArgCalled).toBe(1);

    // End-to-end concurrent ACP sessions sharing one OSMAT_HOME
    let callIdx = 0;
    const acp = new OsmatAcpServer(DEFAULT_DIY_PROFILE, {
      dataDir: homeDir,
      streamTurn: async (req: WireTurnRequest) => {
        callIdx += 1;
        if (callIdx === 1) {
          return makeWireResult({
            stopReason: 'tool_use',
            toolCalls: [{
              id: 's2-user',
              name: 'memory_manage',
              input: { action: 'add', target: 'USER.md', content: 'Session2 prefers dark theme' },
            }],
          });
        }
        if (callIdx === 2) {
          return makeWireResult({ text: 'Saved USER.md' });
        }
        if (callIdx === 3) {
          // Session 1 must see Session 2's USER.md entry in its compiled prompt after reloadMemoryFromDisk
          expect(req.systemBlocks.join('\n')).toContain('Session2 prefers dark theme');
          return makeWireResult({
            stopReason: 'tool_use',
            toolCalls: [{
              id: 's1-mem',
              name: 'memory_manage',
              input: { action: 'add', target: 'MEMORY.md', content: 'Session1 noted build command' },
            }],
          });
        }
        return makeWireResult({ text: 'Saved MEMORY.md' });
      },
    });

    // Open both sessions before either mutates memory
    const s1New = await acp.handleRpcLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: wsDir } }));
    const s2New = await acp.handleRpcLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: wsDir } }));
    const sid1 = (JSON.parse(s1New[0]!) as { result: { sessionId: string } }).result.sessionId;
    const sid2 = (JSON.parse(s2New[0]!) as { result: { sessionId: string } }).result.sessionId;

    // Session 2 updates USER.md
    await acp.handleRpcLine(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: sid2, prompt: 'save user pref' } }));
    // Session 1 later updates MEMORY.md
    await acp.handleRpcLine(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'session/prompt', params: { sessionId: sid1, prompt: 'save memory note' } }));

    const ctxCheck = bootstrapScopedAgentContext({ osmatHomeDir: homeDir, workspaceDir: wsDir });
    const userDisk = readFileSync(ctxCheck.layout.userMemoryFile, 'utf8');
    const memoryDisk = readFileSync(ctxCheck.layout.memoryFile, 'utf8');
    expect(userDisk).toContain('Session2 prefers dark theme');
    expect(memoryDisk).toContain('Session1 noted build command');
  });

  it('scopes refreshDiskSkills and refreshWorkspaceContext to prep.workspace.rootDir during worktree slot runs', async () => {
    const homeDir = makeTempDir('osmat-wt-home-');
    const repoDir = makeTempDir('osmat-wt-repo-');
    initGitRepo(repoDir);

    mkdirSync(join(repoDir, '.Osmat', 'skills'), { recursive: true });
    writeFileSync(join(repoDir, 'AGENTS.md'), 'ROOT_REPO_AGENTS_INSTRUCTIONS\n', 'utf8');
    writeFileSync(
      join(repoDir, '.Osmat', 'skills', 'root-only.md'),
      '---\nid: root-only\nname: Root Only\nsummary: Root skill\n---\nRoot body\n',
      'utf8',
    );

    const slotManager = new WorktreeSlotManager({ dataDir: homeDir });
    const created = await slotManager.createSlot({
      repoPath: repoDir,
      branchName: 'feat/wt-refresh-test',
      taskTitle: 'Worktree refresh scope test',
    });
    slotManager.close();
    expect(created.ok).toBe(true);
    const slotId = created.slot!.slotId;
    const wtRoot = created.slot!.worktreePath;
    mkdirSync(join(wtRoot, '.Osmat', 'skills'), { recursive: true });
    writeFileSync(join(wtRoot, 'AGENTS.md'), 'WORKTREE_SLOT_AGENTS_INSTRUCTIONS\n', 'utf8');
    writeFileSync(
      join(wtRoot, '.Osmat', 'skills', 'wt-only.md'),
      '---\nid: wt-only\nname: Worktree Only\nsummary: Worktree skill\n---\nWorktree body\n',
      'utf8',
    );

    // Direct ScopedAgentContext API check (with and without explicit workspaceDir)
    const ctx = bootstrapScopedAgentContext({ osmatHomeDir: homeDir, workspaceDir: repoDir });
    expect(ctx.refreshWorkspaceContext().agentsMdContent).toContain('ROOT_REPO_AGENTS_INSTRUCTIONS');
    expect(ctx.skillsRegistry.view('root-only')?.source).toBe('project');
    expect(ctx.skillsRegistry.view('wt-only')).toBeUndefined();

    ctx.refreshDiskSkills(wtRoot);
    expect(ctx.skillsRegistry.view('wt-only')?.source).toBe('project');
    expect(ctx.skillsRegistry.view('root-only')).toBeUndefined();
    expect(ctx.refreshWorkspaceContext(wtRoot).agentsMdContent).toContain('WORKTREE_SLOT_AGENTS_INSTRUCTIONS');

    // End-to-end OsmatAcpServer run targeting the worktree slot
    let capturedSystemPrompt = '';
    const acp = new OsmatAcpServer(DEFAULT_DIY_PROFILE, {
      dataDir: homeDir,
      streamTurn: async (req: WireTurnRequest) => {
        capturedSystemPrompt = req.systemBlocks.join('\n');
        return makeWireResult({ text: 'Worktree ok.' });
      },
    });
    const newLines = await acp.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: repoDir } }),
    );
    const sessionId = (JSON.parse(newLines[0]!) as { result: { sessionId: string } }).result.sessionId;
    const promptLines = await acp.handleRpcLine(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/prompt',
        params: { sessionId, prompt: 'inspect worktree', slotId },
      }),
    );
    const finalRpc = JSON.parse(promptLines.at(-1)!) as { result?: { stopReason?: string } };
    expect(finalRpc.result?.stopReason).toBe('end_turn');
    expect(capturedSystemPrompt).toContain('WORKTREE_SLOT_AGENTS_INSTRUCTIONS');
    expect(capturedSystemPrompt).toContain('wt-only');
    expect(capturedSystemPrompt).not.toContain('ROOT_REPO_AGENTS_INSTRUCTIONS');
  });
});

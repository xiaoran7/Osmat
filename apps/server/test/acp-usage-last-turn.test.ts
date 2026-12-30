/**
 * Regression test for ACP `usage_update.used` context window occupancy (`lastTurnUsage`)
 * vs cumulative multi-turn `totalUsage`.
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_DIY_PROFILE } from '@osmat/plugins';
import { OsmatAcpServer } from '../src/acp-server.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('ACP usage_update lastTurnUsage context occupancy', () => {
  it('emits lastTurnUsage as usage_update.used while preserving cumulative session totals in usage', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'osmat-acp-last-turn-'));
    tempDirs.push(workspace);
    let turn = 0;

    const acp = new OsmatAcpServer(
      { ...DEFAULT_DIY_PROFILE, liveApiEndpoint: 'http://127.0.0.1:3425', liveApiKey: 'sk-test' },
      {
        dataDir: null,
        streamTurn: async (req) => {
          turn += 1;
          if (turn === 1) {
            return {
              ok: true,
              protocolUsed: 'anthropic-messages',
              stopReason: 'tool_use',
              text: '',
              thinking: '',
              toolCalls: [{ id: 'tc-1', name: 'todo_write', input: { todos: [{ id: '1', content: 'Check usage', status: 'in_progress' }] } }],
              resolvedModel: req.model.id,
              resolvedProvider: 'anthropic',
              ttftMs: 5,
              usage: {
                inputTokens: 1200,
                outputTokens: 300,
                cacheReadTokens: 800,
                cacheWriteTokens: 200,
                totalInputTokens: 2200,
              },
            };
          }
          return {
            ok: true,
            protocolUsed: 'anthropic-messages',
            stopReason: 'end_turn',
            text: 'Done checking usage.',
            thinking: '',
            toolCalls: [],
            resolvedModel: req.model.id,
            resolvedProvider: 'anthropic',
            ttftMs: 4,
            usage: {
              inputTokens: 400,
              outputTokens: 150,
              cacheReadTokens: 2300,
              cacheWriteTokens: 0,
              totalInputTokens: 2700,
            },
          };
        },
      },
    );

    const newLines = await acp.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: workspace } }),
    );
    const sid = (JSON.parse(newLines[0]!) as { result: { sessionId: string } }).result.sessionId;

    const frames = (
      await acp.handleRpcLine(
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: sid, prompt: 'Run multi-turn task' } }),
      )
    ).map((l) => JSON.parse(l) as Record<string, unknown>);

    expect(turn).toBe(2);
    const usageFrame = frames.find(
      (f) => (f.params as { sessionUpdate?: string } | undefined)?.sessionUpdate === 'usage_update',
    );
    expect(usageFrame).toBeDefined();

    const params = usageFrame!.params as {
      used: number;
      size: number;
      usage: {
        inputTokens: number;
        totalInputTokens: number;
        outputTokens: number;
        cacheReadTokens: number;
        cacheWriteTokens: number;
        totalTokens: number;
      };
    };

    // Context occupancy `used` reflects last turn only: 2700 totalInput + 150 output = 2850
    // (NOT cumulative multi-turn total: (2200 + 300) + (2700 + 150) = 5350)
    expect(params.used).toBe(2850);
    expect(params.size).toBeGreaterThan(0);

    // Cumulative breakdown remains intact for billing/telemetry consumers
    expect(params.usage.inputTokens).toBe(1600);
    expect(params.usage.outputTokens).toBe(450);
    expect(params.usage.cacheReadTokens).toBe(3100);
    expect(params.usage.cacheWriteTokens).toBe(200);
    expect(params.usage.totalInputTokens).toBe(4900);
    expect(params.usage.totalTokens).toBe(5350);
  });

  it('emits post-compaction estimated usage on committed /compact and omits usage_update when skipped', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'osmat-acp-compact-usage-'));
    tempDirs.push(workspace);
    let streamCalls = 0;

    const acp = new OsmatAcpServer(
      { ...DEFAULT_DIY_PROFILE, liveApiEndpoint: 'http://127.0.0.1:3425', liveApiKey: 'sk-test' },
      {
        dataDir: null,
        streamTurn: async (req) => {
          streamCalls += 1;
          return {
            ok: true,
            protocolUsed: 'anthropic-messages',
            stopReason: 'end_turn',
            text: `Turn ${streamCalls} detailed context payload: ${'alpha beta gamma delta epsilon '.repeat(140)}`,
            thinking: '',
            toolCalls: [],
            resolvedModel: req.model.id,
            resolvedProvider: 'anthropic',
            ttftMs: 4,
            usage: {
              inputTokens: 48000,
              outputTokens: 2000,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              totalInputTokens: 48000,
            },
          };
        },
      },
    );

    const newLines = await acp.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: workspace } }),
    );
    const sid = (JSON.parse(newLines[0]!) as { result: { sessionId: string } }).result.sessionId;

    // Seed enough multi-turn history so manual /compact reduces estimated context tokens.
    let lastNormalFrames: Array<Record<string, unknown>> = [];
    for (let i = 1; i <= 4; i += 1) {
      lastNormalFrames = (
        await acp.handleRpcLine(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 10 + i,
            method: 'session/prompt',
            params: { sessionId: sid, prompt: `Step ${i}: ${'context detail '.repeat(80)}` },
          }),
        )
      ).map((l) => JSON.parse(l) as Record<string, unknown>);
    }

    expect(streamCalls).toBe(4);
    const normalUsageFrame = lastNormalFrames.find(
      (f) => (f.params as { sessionUpdate?: string } | undefined)?.sessionUpdate === 'usage_update',
    );
    expect(normalUsageFrame).toBeDefined();
    expect((normalUsageFrame!.params as { used: number }).used).toBe(50000);

    // First manual /compact commits a checkpoint (turnsExecuted === 0) and must emit estimated tokensAfter (> 0).
    const compact1Frames = (
      await acp.handleRpcLine(
        JSON.stringify({ jsonrpc: '2.0', id: 20, method: 'session/prompt', params: { sessionId: sid, prompt: '/compact' } }),
      )
    ).map((l) => JSON.parse(l) as Record<string, unknown>);

    expect(streamCalls).toBe(4);
    const compact1Result = compact1Frames.find((f) => f.id === 20)?.result as {
      stopReason?: string;
      turnsExecuted?: number;
    };
    expect(compact1Result).toMatchObject({ stopReason: 'end_turn', turnsExecuted: 0 });

    const session = acp.getSession(sid)!;
    const compactionEntriesAfterFirst = session.entries.filter((e) => e.kind === 'compaction');
    expect(compactionEntriesAfterFirst).toHaveLength(1);
    const expectedTokensAfter = Math.round(compactionEntriesAfterFirst[0]!.compaction!.tokensAfter);
    expect(expectedTokensAfter).toBeGreaterThan(0);
    expect(expectedTokensAfter).toBeLessThan(compactionEntriesAfterFirst[0]!.compaction!.tokensBefore);

    const compact1UsageFrame = compact1Frames.find(
      (f) => (f.params as { sessionUpdate?: string } | undefined)?.sessionUpdate === 'usage_update',
    );
    expect(compact1UsageFrame).toBeDefined();
    const compact1Usage = compact1UsageFrame!.params as {
      used: number;
      size: number;
      estimated?: boolean;
      usage?: Record<string, unknown>;
    };
    expect(compact1Usage.used).toBe(expectedTokensAfter);
    expect(compact1Usage.size).toBeGreaterThan(0);
    expect(compact1Usage.estimated).toBe(true);
    expect(compact1Usage.usage).toEqual({
      contextWindow: compact1Usage.size,
      estimated: true,
      reported: false,
    });

    // Consecutive manual /compact is skipped (no further reduction) and must NOT emit usage_update with used: 0.
    const compact2Frames = (
      await acp.handleRpcLine(
        JSON.stringify({ jsonrpc: '2.0', id: 21, method: 'session/prompt', params: { sessionId: sid, prompt: '/compact' } }),
      )
    ).map((l) => JSON.parse(l) as Record<string, unknown>);

    expect(streamCalls).toBe(4);
    const compact2Result = compact2Frames.find((f) => f.id === 21)?.result as {
      stopReason?: string;
      turnsExecuted?: number;
    };
    expect(compact2Result).toMatchObject({ stopReason: 'end_turn', turnsExecuted: 0 });
    expect(session.entries.filter((e) => e.kind === 'compaction')).toHaveLength(1);

    const compact2UsageFrame = compact2Frames.find(
      (f) => (f.params as { sessionUpdate?: string } | undefined)?.sessionUpdate === 'usage_update',
    );
    expect(compact2UsageFrame).toBeUndefined();
  });
});

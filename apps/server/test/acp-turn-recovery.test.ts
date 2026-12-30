import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionTreeEntry } from '@osmat/protocol';
import { DEFAULT_DIY_PROFILE } from '@osmat/plugins';
import { OsmatAcpServer } from '../src/acp-server.js';
import { AcpSessionStore, recoverCaughtAcpTurn } from '../src/acp-session-store.js';

function rpc(id: number, method: string, params: Record<string, unknown> = {}): string {
  return JSON.stringify({ jsonrpc: '2.0', id, method, params });
}

function parseLast(lines: string[]): Record<string, unknown> {
  return JSON.parse(lines.at(-1)!) as Record<string, unknown>;
}

describe('OsmatAcpServer turn recovery preserving compaction and system_delta entries', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  async function makeTempDirs(): Promise<{ dataDir: string; wsDir: string }> {
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-acp-recovery-data-'));
    const wsDir = await mkdtemp(join(tmpdir(), 'osmat-acp-recovery-ws-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    cleanups.push(() => rm(wsDir, { recursive: true, force: true }));
    return { dataDir, wsDir };
  }

  it('preserves committed compaction and system_delta entries across mid-stream error with partial reply and SQLite reload', async () => {
    const { dataDir, wsDir } = await makeTempDirs();
    const hugeChunk = 'history-context-block-'.repeat(4500);
    let callCount = 0;

    const acp = new OsmatAcpServer(DEFAULT_DIY_PROFILE, {
      dataDir,
      streamTurn: async (req) => {
        callCount += 1;
        if (callCount <= 3) {
          const reply = `turn-${callCount}-reply-${hugeChunk}`;
          req.onEvent?.({ type: 'text_delta', delta: reply });
          return {
            ok: true,
            protocolUsed: 'openai-responses',
            stopReason: 'end_turn',
            text: reply,
            thinking: '',
            toolCalls: [],
            resolvedModel: req.model.id,
            resolvedProvider: 'openai',
            ttftMs: 1,
            usage: { inputTokens: 40_000, outputTokens: 2_000, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        }
        req.onEvent?.({ type: 'text_delta', delta: '压缩后部分输出' });
        throw new Error('ECONNRESET');
      },
    });
    cleanups.push(() => acp.dispose());

    const sid = (parseLast(await acp.handleRpcLine(rpc(1, 'session/new', { cwd: wsDir }))).result as { sessionId: string }).sessionId;
    for (let i = 1; i <= 3; i += 1) {
      const okRes = parseLast(await acp.handleRpcLine(rpc(1 + i, 'session/prompt', {
        sessionId: sid,
        prompt: `seed-turn-${i}-${hugeChunk}`,
        contextPolicy: { thresholdPct: 0, keepRecentTurns: 1 },
      })));
      expect(okRes.error).toBeUndefined();
    }
    const beforeCount = acp.getSession(sid)!.entries.length;

    const errRes = parseLast(await acp.handleRpcLine(rpc(10, 'session/prompt', {
      sessionId: sid,
      prompt: 'trigger compaction then fail mid-stream',
      contextPolicy: { thresholdPct: 10, keepRecentTurns: 1 },
    })));
    expect((errRes.error as { code: number; message: string })).toMatchObject({ code: -32603, message: 'ECONNRESET' });

    const assertPreservedTurn = (entries: SessionTreeEntry[]) => {
      const turnEntries = entries.slice(beforeCount);
      const kinds = turnEntries.map((e) => e.kind);
      expect(kinds[0]).toBe('user');
      expect(kinds).toContain('system_delta');
      expect(kinds).toContain('compaction');
      expect(kinds.at(-1)).toBe('assistant');
      const partialEntry = turnEntries.at(-1)!;
      const lastPreservedBeforePartial = turnEntries.at(-2)!;
      expect(partialEntry.title).toBe('Partial Assistant Reply');
      expect(partialEntry.content).toBe('压缩后部分输出');
      expect(partialEntry.parentId).toBe(lastPreservedBeforePartial.id);
      for (let i = 1; i < turnEntries.length; i += 1) {
        expect(turnEntries[i]!.parentId).toBe(turnEntries[i - 1]!.id);
      }
      expect(turnEntries[0]!.parentId).toBe(entries[beforeCount - 1]!.id);
    };

    assertPreservedTurn(acp.getSession(sid)!.entries);
    await acp.dispose();

    const store = new AcpSessionStore(dataDir);
    cleanups.push(async () => { store.close(); });
    const reloaded = store.loadSession(sid);
    expect(reloaded).toBeDefined();
    assertPreservedTurn(reloaded!.entries);
  });

  it('retains committed compaction and system_delta entries when mid-turn error occurs with zero streamed assistant text', async () => {
    const { dataDir, wsDir } = await makeTempDirs();
    const hugeChunk = 'zero-partial-context-block-'.repeat(4500);
    let callCount = 0;

    const acp = new OsmatAcpServer(DEFAULT_DIY_PROFILE, {
      dataDir,
      streamTurn: async (req) => {
        callCount += 1;
        if (callCount <= 3) {
          const reply = `seed-reply-${callCount}-${hugeChunk}`;
          req.onEvent?.({ type: 'text_delta', delta: reply });
          return {
            ok: true,
            protocolUsed: 'openai-responses',
            stopReason: 'end_turn',
            text: reply,
            thinking: '',
            toolCalls: [],
            resolvedModel: req.model.id,
            resolvedProvider: 'openai',
            ttftMs: 1,
            usage: { inputTokens: 40_000, outputTokens: 2_000, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        }
        throw new Error('ECONNRESET_BEFORE_TEXT');
      },
    });
    cleanups.push(() => acp.dispose());

    const sid = (parseLast(await acp.handleRpcLine(rpc(1, 'session/new', { cwd: wsDir }))).result as { sessionId: string }).sessionId;
    for (let i = 1; i <= 3; i += 1) {
      await acp.handleRpcLine(rpc(1 + i, 'session/prompt', {
        sessionId: sid,
        prompt: `seed-zero-${i}-${hugeChunk}`,
        contextPolicy: { thresholdPct: 0, keepRecentTurns: 1 },
      }));
    }
    const beforeCount = acp.getSession(sid)!.entries.length;

    const errRes = parseLast(await acp.handleRpcLine(rpc(10, 'session/prompt', {
      sessionId: sid,
      prompt: 'compact then crash before any delta',
      contextPolicy: { thresholdPct: 10, keepRecentTurns: 1 },
    })));
    expect((errRes.error as { code: number; message: string })).toMatchObject({ code: -32603, message: 'ECONNRESET_BEFORE_TEXT' });

    const assertZeroPartial = (entries: SessionTreeEntry[]) => {
      const turnEntries = entries.slice(beforeCount);
      const kinds = turnEntries.map((e) => e.kind);
      expect(kinds[0]).toBe('user');
      expect(kinds).toContain('system_delta');
      expect(kinds).toContain('compaction');
      expect(kinds).not.toContain('assistant');
      const ids = entries.map((e) => e.id);
      expect(new Set(ids).size).toBe(ids.length);
      for (let i = 1; i < turnEntries.length; i += 1) {
        expect(turnEntries[i]!.parentId).toBe(turnEntries[i - 1]!.id);
      }
      expect(turnEntries[0]!.parentId).toBe(entries[beforeCount - 1]!.id);
    };

    assertZeroPartial(acp.getSession(sid)!.entries);
    await acp.dispose();

    const store = new AcpSessionStore(dataDir);
    cleanups.push(async () => { store.close(); });
    assertZeroPartial(store.loadSession(sid)!.entries);
  });

  it('recoverCaughtAcpTurn preserves user, system_delta, context_edit, and compaction in order and links Partial Assistant Reply to last preserved ID', async () => {
    const { dataDir, wsDir } = await makeTempDirs();
    const acp = new OsmatAcpServer(DEFAULT_DIY_PROFILE, { dataDir });
    cleanups.push(() => acp.dispose());
    const sid = (parseLast(await acp.handleRpcLine(rpc(1, 'session/new', { cwd: wsDir }))).result as { sessionId: string }).sessionId;
    const session = acp.getSession(sid)!;
    const now = '2026-12-29T12:00:00.000Z';

    session.history.push({ id: 'h_u1', role: 'user', kind: 'message', text: 'turn 1', content: 'turn 1', timestamp: now });
    const entries: SessionTreeEntry[] = [
      { id: 'u1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'turn 1' },
      { id: 'sd1', parentId: 'u1', timestamp: now, kind: 'system_delta', harnessMode: 'pi-sovereign', content: 'sys delta' },
      {
        id: 'ce1', parentId: 'sd1', timestamp: now, kind: 'context_edit', harnessMode: 'pi-sovereign',
        contextEdit: { targetEntryId: 'old_1', action: 'fold', foldedSummary: 'folded', savedTokens: 120 },
      },
      {
        id: 'cmp1', parentId: 'ce1', timestamp: now, kind: 'compaction', harnessMode: 'pi-sovereign', content: 'summary',
        compaction: {
          trigger: 'threshold', firstKeptEntryId: 'u1', tokensBefore: 5000, tokensAfter: 1200,
          summary: 'summary', preservedGoals: [], readFiles: [], modifiedFiles: [],
        },
      },
    ];
    const partial: SessionTreeEntry = {
      id: 'a_partial', parentId: 'u1', timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', content: 'halfway',
    };

    recoverCaughtAcpTurn({
      session,
      store: null,
      snap: {
        prevTitle: 'Osmat ACP Session', prevModelId: session.modelId, prevCancelled: false,
        prevUpdatedAt: session.updatedAt, priorEntryCount: 0, priorHistoryCount: 0,
        nextTitle: 'turn 1', requestedModelId: session.modelId,
      },
      entries,
      resolvedMode: 'pi-sovereign',
      modelId: session.modelId,
      wasCancelled: false,
      partial,
      caughtAt: now,
    });

    expect(session.entries.map((e) => [e.id, e.kind, e.parentId])).toEqual([
      ['u1', 'user', null],
      ['sd1', 'system_delta', 'u1'],
      ['ce1', 'context_edit', 'sd1'],
      ['cmp1', 'compaction', 'ce1'],
      ['a_partial', 'assistant', 'cmp1'],
    ]);
    expect(session.entries.at(-1)?.title).toBe('Partial Assistant Reply');
  });
});

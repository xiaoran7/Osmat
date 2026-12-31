import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionTreeEntry, WireStreamFn } from '@osmat/protocol';
import { DEFAULT_DIY_PROFILE } from '@osmat/plugins';
import { OsmatAcpServer } from '../src/acp-server.js';
import { AcpSessionStore } from '../src/acp-session-store.js';

function rpc(id: number, method: string, params: Record<string, unknown> = {}): string {
  return JSON.stringify({ jsonrpc: '2.0', id, method, params });
}

function parseLast(lines: string[]): Record<string, unknown> {
  return JSON.parse(lines.at(-1)!) as Record<string, unknown>;
}

describe('OsmatAcpServer SQLite persistence, LRU cache, and transactional error recovery', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  async function makeTempDirs(): Promise<{ dataDir: string; wsDir: string }> {
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-acp-sql-data-'));
    const wsDir = await mkdtemp(join(tmpdir(), 'osmat-acp-sql-ws-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    cleanups.push(() => rm(wsDir, { recursive: true, force: true }));
    return { dataDir, wsDir };
  }

  it('persists sessions across restarts, restores context on follow-up prompts, enforces 0o600, and never stores API keys', async () => {
    const { dataDir, wsDir } = await makeTempDirs();
    const observedPromptHistories: string[][] = [];
    const secretKey = 'sk-acp-never-persist-this-secret-999';

    const streamTurn: WireStreamFn = async (req) => {
      observedPromptHistories.push(
        req.messages.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))),
      );
      const reply = `Reply #${observedPromptHistories.length}: ${req.messages.length} msgs`;
      req.onEvent?.({ type: 'thinking_delta', delta: '思考过程' });
      req.onEvent?.({ type: 'text_delta', delta: reply });
      return {
        ok: true,
        protocolUsed: 'anthropic-messages',
        stopReason: 'end_turn',
        text: reply,
        thinking: '思考过程',
        toolCalls: [],
        resolvedModel: req.model.id,
        resolvedProvider: 'anthropic',
        ttftMs: 2,
        usage: { inputTokens: 20, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };

    const acp1 = new OsmatAcpServer(
      { ...DEFAULT_DIY_PROFILE, liveApiEndpoint: 'https://api.example.test/v1', liveApiKey: secretKey },
      { dataDir, apiKey: secretKey, streamTurn },
    );
    cleanups.push(() => acp1.dispose());

    const newRes = parseLast(await acp1.handleRpcLine(rpc(1, 'session/new', { cwd: wsDir })));
    const sid = (newRes.result as { sessionId: string }).sessionId;
    const strippedSid = sid.slice('osmat_'.length);

    const p1 = parseLast(
      await acp1.handleRpcLine(rpc(2, 'session/prompt', { sessionId: sid, prompt: '第一轮：你好 Osmat', apiKey: secretKey })),
    );
    expect((p1.result as { stopReason: string }).stopReason).toBe('end_turn');

    await acp1.dispose();

    const dbPath = join(dataDir, 'osmat-acp-sessions.db');
    expect(existsSync(dbPath)).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(dbPath).mode & 0o777).toBe(0o600);
    }
    const rawDbText = readFileSync(dbPath).toString('latin1');
    expect(rawDbText).not.toContain(secretKey);

    // Boot second instance on the same dataDir
    const acp2 = new OsmatAcpServer(DEFAULT_DIY_PROFILE, { dataDir, streamTurn });
    cleanups.push(() => acp2.dispose());

    // Discover reads metadata without requiring RAM cache hydration
    const disc = parseLast(await acp2.handleRpcLine(rpc(3, 'agenthub/discover')));
    const discSessions = (disc.result as { sessions: Array<{ sessionId: string; cwd: string; title: string; historyCount: number }> }).sessions;
    expect(discSessions).toHaveLength(1);
    expect(discSessions[0]).toMatchObject({
      sessionId: sid,
      cwd: wsDir,
      title: '第一轮：你好 Osmat',
      historyCount: 3, // user + thinking + assistant message
    });
    expect(acp2.getSession(sid)).toBeUndefined();

    // Load with stripped ID hydrates from SQLite
    const loaded = parseLast(await acp2.handleRpcLine(rpc(4, 'session/load', { sessionId: strippedSid })));
    expect(loaded.error).toBeUndefined();
    const loadResult = loaded.result as { sessionId: string; cwd: string; title: string; items: Array<{ content: string }> };
    expect(loadResult.sessionId).toBe(sid);
    expect(loadResult.cwd).toBe(wsDir);
    expect(loadResult.title).toBe('第一轮：你好 Osmat');
    expect(loadResult.items.map((i) => i.content)).toEqual(['第一轮：你好 Osmat', '思考过程', 'Reply #1: 1 msgs']);

    // History RPC returns full redacted history
    const hist = parseLast(await acp2.handleRpcLine(rpc(5, 'agenthub/history', { sessionId: sid })));
    expect((hist.result as { items: unknown[] }).items).toHaveLength(3);

    // Follow-up prompt receives prior entries context from SQLite
    const p2 = parseLast(await acp2.handleRpcLine(rpc(6, 'session/prompt', { sessionId: sid, prompt: '第二轮：继续' })));
    expect((p2.result as { stopReason: string }).stopReason).toBe('end_turn');
    expect(observedPromptHistories[1]!.some((m) => m.includes('第一轮：你好 Osmat'))).toBe(true);
    expect(observedPromptHistories[1]!.some((m) => m.includes('Reply #1: 1 msgs'))).toBe(true);
  });

  it('evicts only idle LRU sessions at 256 cap, preserves hot and active sessions in RAM, and reloads evicted sessions from SQLite', async () => {
    const { dataDir, wsDir } = await makeTempDirs();
    let releaseActiveTurn!: () => void;
    const activeTurnGate = new Promise<void>((r) => {
      releaseActiveTurn = r;
    });
    let markActiveStarted!: () => void;
    const activeStarted = new Promise<void>((r) => {
      markActiveStarted = r;
    });

    const streamTurn: WireStreamFn = async (req) => {
      const promptText = String(req.messages.at(-1)?.content ?? '');
      if (promptText === 'HOLD_ACTIVE') {
        markActiveStarted();
        await activeTurnGate;
      }
      const text = `echo:${promptText}`;
      req.onEvent?.({ type: 'text_delta', delta: text });
      return {
        ok: true,
        protocolUsed: 'openai-responses',
        stopReason: 'end_turn',
        text,
        thinking: '',
        toolCalls: [],
        resolvedModel: req.model.id,
        resolvedProvider: 'openai',
        ttftMs: 1,
        usage: { inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };

    const acp = new OsmatAcpServer(DEFAULT_DIY_PROFILE, { dataDir, streamTurn });
    cleanups.push(() => acp.dispose());

    const hotSid = (parseLast(await acp.handleRpcLine(rpc(1, 'session/new', { cwd: wsDir, title: 'Hot Session' }))).result as { sessionId: string }).sessionId;
    const activeSid = (parseLast(await acp.handleRpcLine(rpc(2, 'session/new', { cwd: wsDir, title: 'Active Session' }))).result as { sessionId: string }).sessionId;
    const idleSid = (parseLast(await acp.handleRpcLine(rpc(3, 'session/new', { cwd: wsDir, title: 'Idle Evictable' }))).result as { sessionId: string }).sessionId;

    // Give idleSid a persisted turn before it gets evicted
    await acp.handleRpcLine(rpc(4, 'session/prompt', { sessionId: idleSid, prompt: 'Remember me on disk' }));

    // Start long-running turn on activeSid
    const activePromise = acp.handleRpcLine(rpc(5, 'session/prompt', { sessionId: activeSid, prompt: 'HOLD_ACTIVE' }));
    await activeStarted;
    const inFlight = parseLast(await acp.handleRpcLine(rpc(6, 'session/load', { sessionId: activeSid })));
    const pending = (inFlight.result as { items: Array<{ id: string; role: string; content: string }> }).items;
    expect(pending).toEqual([expect.objectContaining({ role: 'user', content: 'HOLD_ACTIVE' })]);

    // Create 260 more sessions while periodically touching hotSid
    for (let i = 0; i < 260; i += 1) {
      await acp.handleRpcLine(rpc(100 + i, 'session/new', { cwd: wsDir }));
      if (i % 60 === 0) {
        await acp.handleRpcLine(rpc(500 + i, 'session/load', { sessionId: hotSid }));
      }
    }

    // Hot session & active session stay resident in RAM; idle session evicted from RAM only
    expect(acp.getSession(hotSid)).toBeDefined();
    expect(acp.getSession(activeSid)).toBeDefined();
    expect(acp.getSession(idleSid)).toBeUndefined();

    // Discover still lists all 263 persisted sessions
    const disc = parseLast(await acp.handleRpcLine(rpc(900, 'agenthub/discover')));
    expect((disc.result as { sessions: unknown[] }).sessions).toHaveLength(263);

    // Loading and prompting the evicted idle session transparently reloads from SQLite without -32004
    const reloaded = parseLast(await acp.handleRpcLine(rpc(901, 'session/load', { sessionId: idleSid })));
    expect(reloaded.error).toBeUndefined();
    expect((reloaded.result as { items: Array<{ content: string }> }).items.some((i) => i.content === 'echo:Remember me on disk')).toBe(true);
    expect(acp.getSession(idleSid)).toBeDefined();

    const followUp = parseLast(await acp.handleRpcLine(rpc(902, 'session/prompt', { sessionId: idleSid, prompt: 'Back from disk' })));
    expect(followUp.error).toBeUndefined();
    expect((followUp.result as { stopReason: string }).stopReason).toBe('end_turn');

    releaseActiveTurn();
    const activeRes = parseLast(await activePromise);
    expect((activeRes.result as { stopReason: string }).stopReason).toBe('end_turn');
    const settled = parseLast(await acp.handleRpcLine(rpc(903, 'agenthub/history', { sessionId: activeSid })));
    expect((settled.result as { items: unknown[] }).items).toEqual([pending[0], expect.objectContaining({ role: 'assistant' })]);
  });

  it('rolls back pre-turn state on pre-stream errors without mutating title, history, or entries', async () => {
    const { dataDir, wsDir } = await makeTempDirs();
    let shouldThrowInStream = false;

    const acp1 = new OsmatAcpServer(DEFAULT_DIY_PROFILE, {
      dataDir,
      streamTurn: async (req) => {
        if (shouldThrowInStream) throw new Error('Simulated pre-stream transport crash');
        req.onEvent?.({ type: 'text_delta', delta: 'First reply' });
        return {
          ok: true,
          protocolUsed: 'openai-responses',
          stopReason: 'end_turn',
          text: 'First reply',
          thinking: '',
          toolCalls: [],
          resolvedModel: req.model.id,
          resolvedProvider: 'openai',
          ttftMs: 1,
          usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });
    cleanups.push(() => acp1.dispose());

    // Case 1: Fresh session throws inside reloadMemoryFromDisk before loop runs
    const sidFresh = (parseLast(await acp1.handleRpcLine(rpc(1, 'session/new', { cwd: wsDir }))).result as { sessionId: string }).sessionId;
    const freshSession = acp1.getSession(sidFresh)!;
    freshSession.context.reloadMemoryFromDisk = () => {
      throw new Error('Simulated disk read error');
    };
    const errFresh = parseLast(await acp1.handleRpcLine(rpc(2, 'session/prompt', { sessionId: sidFresh, prompt: 'Should rollback title' })));
    expect((errFresh.error as { code: number; message: string }).code).toBe(-32603);
    expect(freshSession.title).toBe('Osmat ACP Session');
    expect(freshSession.history).toHaveLength(0);
    expect(freshSession.entries).toHaveLength(0);

    // Case 2: Existing session succeeds on turn 1, then throws pre-stream on turn 2
    const sidExisting = (parseLast(await acp1.handleRpcLine(rpc(3, 'session/new', { cwd: wsDir }))).result as { sessionId: string }).sessionId;
    await acp1.handleRpcLine(rpc(4, 'session/prompt', { sessionId: sidExisting, prompt: 'Valid turn 1' }));
    const existingSession = acp1.getSession(sidExisting)!;
    expect(existingSession.title).toBe('Valid turn 1');
    const prevEntriesLen = existingSession.entries.length;
    const prevHistoryLen = existingSession.history.length;

    shouldThrowInStream = true;
    const errTurn2 = parseLast(await acp1.handleRpcLine(rpc(5, 'session/prompt', { sessionId: sidExisting, prompt: 'Crash before delta' })));
    expect((errTurn2.error as { code: number }).code).toBe(-32603);
    expect(existingSession.title).toBe('Valid turn 1');
    expect(existingSession.entries).toHaveLength(prevEntriesLen);
    expect(existingSession.history).toHaveLength(prevHistoryLen);

    await acp1.dispose();

    // Verify rolled-back state matches on disk after restart
    const acp2 = new OsmatAcpServer(DEFAULT_DIY_PROFILE, { dataDir });
    cleanups.push(() => acp2.dispose());
    const reloadedFresh = parseLast(await acp2.handleRpcLine(rpc(6, 'session/load', { sessionId: sidFresh })));
    expect((reloadedFresh.result as { title: string; items: unknown[] })).toMatchObject({ title: 'Osmat ACP Session', items: [] });
    const reloadedExisting = parseLast(await acp2.handleRpcLine(rpc(7, 'session/load', { sessionId: sidExisting })));
    expect((reloadedExisting.result as { items: unknown[] }).items).toHaveLength(prevHistoryLen);
  });

  it('continues from the latest persisted turn when another ACP instance has appended to a cached session', async () => {
    const { dataDir, wsDir } = await makeTempDirs();
    const streamTurn: WireStreamFn = async req => ({
      ok: true, protocolUsed: 'openai-responses', text: 'answer', thinking: '', resolvedModel: req.model.id,
      resolvedProvider: 'openai', ttftMs: 1, stopReason: 'end_turn', toolCalls: [],
      usage: { inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });
    const a = new OsmatAcpServer(DEFAULT_DIY_PROFILE, { dataDir, streamTurn });
    const b = new OsmatAcpServer(DEFAULT_DIY_PROFILE, { dataDir, streamTurn });
    cleanups.push(() => a.dispose(), () => b.dispose());
    const { sessionId } = parseLast(await a.handleRpcLine(rpc(1, 'session/new', { cwd: wsDir }))).result as { sessionId: string };
    const send = async (client: OsmatAcpServer, prompt: string) => {
      const response = parseLast(await client.handleRpcLine(rpc(2, 'session/prompt', { sessionId, prompt })));
      expect(response.result).toMatchObject({ stopReason: 'end_turn' });
    };
    await send(a, 'first');
    await b.handleRpcLine(rpc(3, 'session/load', { sessionId }));
    await send(a, 'second');
    await send(b, 'third');

    const reader = new AcpSessionStore(dataDir);
    try {
      const snapshot = reader.loadSession(sessionId)!;
      expect(() => reader.commitTurn({
        ...snapshot, title: 'Stale title', historyCount: 4,
        entrySeqStart: 2, newEntries: snapshot.entries.slice(0, 2),
        historySeqStart: 2, newHistoryItems: snapshot.history.slice(0, 2),
      })).toThrow(/session changed/i);
      const saved = reader.loadSession(sessionId)!;
      expect(saved.title).toBe(snapshot.title);
      expect(saved.history.map(item => item.content)).toEqual(['first', 'answer', 'second', 'answer', 'third', 'answer']);
      expect(saved.entries.filter(e => e.kind === 'user').map(e => e.content)).toEqual(['first', 'second', 'third']);
    } finally {
      reader.close();
    }
  });

  it('does not commit a failed write twice or expose a phantom reply on retry', async () => {
    const { dataDir, wsDir } = await makeTempDirs();
    const acp = new OsmatAcpServer(DEFAULT_DIY_PROFILE, {
      dataDir,
      streamTurn: async req => {
        req.onEvent?.({ type: 'text_delta', delta: 'answer' });
        return {
          ok: true, protocolUsed: 'openai-responses', text: 'answer', thinking: '', resolvedModel: req.model.id,
          resolvedProvider: 'openai', ttftMs: 1, stopReason: 'end_turn', toolCalls: [],
          usage: { inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });
    cleanups.push(() => acp.dispose());
    const { sessionId } = parseLast(await acp.handleRpcLine(rpc(1, 'session/new', { cwd: wsDir }))).result as { sessionId: string };
    const write = vi.spyOn(AcpSessionStore.prototype, 'commitTurn').mockImplementationOnce(() => { throw new Error('disk full'); });
    try {
      const failed = parseLast(await acp.handleRpcLine(rpc(2, 'session/prompt', { sessionId, prompt: 'try' })));
      expect(failed.error).toMatchObject({ code: -32603 });
      expect(write).toHaveBeenCalledTimes(1);
      expect(acp.getSession(sessionId)).toMatchObject({ history: [], entries: [] });
      await acp.handleRpcLine(rpc(3, 'session/prompt', { sessionId, prompt: 'retry' }));
      expect(write).toHaveBeenCalledTimes(2);
      expect(acp.getSession(sessionId)?.history.map(item => item.content)).toEqual(['retry', 'answer']);
    } finally {
      write.mockRestore();
    }
  });

  it('preserves running answer IDs across a tool round, completion and SQLite reload', async () => {
    const { dataDir, wsDir } = await makeTempDirs();
    const ready = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let index = 0;
    const acp = new OsmatAcpServer(DEFAULT_DIY_PROFILE, {
      dataDir,
      streamTurn: async req => {
        const turn = index++;
        const text = turn === 0 ? '检查目录' : '已完成';
        req.onEvent?.({ type: 'text_delta', delta: text });
        ready[turn]!.resolve();
        await gates[turn]!.promise;
        return {
          ok: true, protocolUsed: 'openai-responses', text, thinking: '', resolvedModel: req.model.id,
          resolvedProvider: 'openai', ttftMs: 1, stopReason: turn === 0 ? 'tool_use' : 'end_turn',
          toolCalls: turn === 0 ? [{ id: 'list-1', name: 'list_dir', input: { path: '.' } }] : [],
          usage: { inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });
    cleanups.push(() => acp.dispose());
    const { sessionId } = parseLast(await acp.handleRpcLine(rpc(1, 'session/new', { cwd: wsDir }))).result as { sessionId: string };
    const read = async (server: OsmatAcpServer, method = 'session/load') => {
      const result = parseLast(await server.handleRpcLine(rpc(3, method, { sessionId }))).result;
      return (result as { items: Array<{ id: string; content: string; status: string; kind: string }> }).items;
    };
    const job = acp.handleRpcLine(rpc(2, 'session/prompt', { sessionId, prompt: '列出目录' }));
    await ready[0]!.promise;
    const first = await read(acp);
    expect(first.at(-1)).toMatchObject({ content: '检查目录', status: 'running' });
    gates[0]!.resolve();
    await ready[1]!.promise;
    const live = await read(acp, 'agenthub/history');
    expect(live.some(item => item.kind === 'tool')).toBe(true);
    expect(live.at(-1)).toMatchObject({ content: '已完成', status: 'running' });
    expect(live[1]?.id).toBe(first[1]?.id);
    gates[1]!.resolve();
    await job;
    const final = await read(acp);
    expect(final.map(item => item.id)).toEqual(live.map(item => item.id));
    expect(final.at(-1)?.status).toBe('completed');
    await acp.dispose();
    const restarted = new OsmatAcpServer(DEFAULT_DIY_PROFILE, { dataDir });
    cleanups.push(() => restarted.dispose());
    expect(await read(restarted)).toEqual(final);
  });

  it('flushes partial streamed thinking and text into both entries and history on mid-stream throw and mid-stream cancel', async () => {
    const { dataDir, wsDir } = await makeTempDirs();
    let mode: 'throw' | 'cancel' = 'throw';
    let markCancelReady!: () => void;
    const cancelReady = new Promise<void>((r) => {
      markCancelReady = r;
    });

    const acp1 = new OsmatAcpServer(DEFAULT_DIY_PROFILE, {
      dataDir,
      streamTurn: async (req) => {
        if (mode === 'throw') {
          req.onEvent?.({ type: 'thinking_delta', delta: '中途思考' });
          req.onEvent?.({ type: 'text_delta', delta: '中途输出文本' });
          throw new Error('Upstream stream reset');
        }
        req.onEvent?.({ type: 'thinking_delta', delta: '取消前思考' });
        req.onEvent?.({ type: 'text_delta', delta: '取消前部分回复' });
        markCancelReady();
        await new Promise<void>((resolveWait) => {
          if (req.signal?.aborted) return resolveWait();
          req.signal?.addEventListener('abort', () => resolveWait(), { once: true });
        });
        throw new Error('AbortError');
      },
    });
    cleanups.push(() => acp1.dispose());

    // Case A: mid-stream error throw
    const sidErr = (parseLast(await acp1.handleRpcLine(rpc(1, 'session/new', { cwd: wsDir }))).result as { sessionId: string }).sessionId;
    const errRes = parseLast(await acp1.handleRpcLine(rpc(2, 'session/prompt', { sessionId: sidErr, prompt: '触发中途报错' })));
    expect((errRes.error as { code: number }).code).toBe(-32603);
    const errSession = acp1.getSession(sidErr)!;
    expect(errSession.title).toBe('触发中途报错');
    expect(errSession.entries.map((e) => e.kind)).toEqual(['user', 'system_delta', 'assistant']);
    expect(errSession.entries[2]).toMatchObject({
      content: '中途输出文本',
      thinking: '中途思考',
      parentId: errSession.entries[1]!.id,
    });
    expect(errSession.history.map((h) => h.content)).toEqual(['触发中途报错', '中途思考', '中途输出文本']);

    // Case B: mid-stream cancel + throw
    mode = 'cancel';
    const sidCancel = (parseLast(await acp1.handleRpcLine(rpc(3, 'session/new', { cwd: wsDir }))).result as { sessionId: string }).sessionId;
    const promptPromise = acp1.handleRpcLine(rpc(4, 'session/prompt', { sessionId: sidCancel, prompt: '触发中途取消' }));
    await cancelReady;
    const preview = parseLast(await acp1.handleRpcLine(rpc(10, 'session/load', { sessionId: sidCancel })));
    const ids = (preview.result as { items: Array<{ id: string }> }).items.map(item => item.id);
    await acp1.handleRpcLine(rpc(5, 'session/cancel', { sessionId: sidCancel }));
    const cancelRes = parseLast(await promptPromise);
    expect((cancelRes.result as { stopReason: string }).stopReason).toBe('cancelled');
    const cancelSession = acp1.getSession(sidCancel)!;
    expect(cancelSession.history.map(item => item.id)).toEqual(ids);
    expect(cancelSession.cancelled).toBe(true);
    expect(cancelSession.entries.map((e) => e.kind)).toEqual(['user', 'system_delta', 'assistant']);
    expect(cancelSession.entries[2]).toMatchObject({
      content: '取消前部分回复',
      thinking: '取消前思考',
      parentId: cancelSession.entries[1]!.id,
    });
    expect(cancelSession.history.map((h) => h.content)).toEqual(['触发中途取消', '取消前思考', '取消前部分回复']);

    await acp1.dispose();

    // Restart and verify both partial turns persisted consistently
    const acp2 = new OsmatAcpServer(DEFAULT_DIY_PROFILE, { dataDir });
    cleanups.push(() => acp2.dispose());
    const loadErr = parseLast(await acp2.handleRpcLine(rpc(6, 'session/load', { sessionId: sidErr })));
    expect((loadErr.result as { items: Array<{ content: string }> }).items.map((i) => i.content)).toEqual([
      '触发中途报错',
      '中途思考',
      '中途输出文本',
    ]);
    const loadCancel = parseLast(await acp2.handleRpcLine(rpc(7, 'session/load', { sessionId: sidCancel })));
    expect((loadCancel.result as { cancelled: boolean; items: Array<{ content: string }> })).toMatchObject({
      cancelled: true,
    });
    expect((loadCancel.result as { items: Array<{ content: string }> }).items.map((i) => i.content)).toEqual([
      '触发中途取消',
      '取消前思考',
      '取消前部分回复',
    ]);
  });

  it('round-trips multi-branch entries, legacy flat entries, Chinese/emoji text, long tool outputs, and recovers corrupt DB files', async () => {
    const { dataDir, wsDir } = await makeTempDirs();
    const now = '2026-12-25T12:00:00.000Z';
    const longOutput = `长工具输出🚀✨\n${'中文日志行-'.repeat(4000)}END_MARKER_40K`;

    const branchEntries: SessionTreeEntry[] = [
      { id: 'u1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: '根问题 🧪' },
      { id: 'a1', parentId: 'u1', timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', content: '根回答' },
      { id: 'u2a', parentId: 'a1', timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: '分支 A 🎯' },
      { id: 't2a', parentId: 'u2a', timestamp: now, kind: 'tool_result', harnessMode: 'pi-sovereign', toolName: 'shell', content: longOutput },
      { id: 'u2b', parentId: 'a1', timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: '分支 B 🚀' },
    ];
    const legacyFlatEntries: SessionTreeEntry[] = [
      { id: 'flat1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: '旧版扁平消息 1' },
      { id: 'flat2', parentId: null, timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', content: '旧版扁平回复 2 ✅' },
    ];

    const store1 = new AcpSessionStore(dataDir);
    store1.createSession({
      sessionId: 'osmat_branch_fixture',
      cwd: wsDir,
      title: '多分支与长输出测试 🚀',
      modelId: 'anthropic/claude-opus-4-6',
      harnessMode: 'auto',
      cancelled: false,
      createdAt: now,
      updatedAt: now,
      lastAccessedAt: now,
      historyCount: 0,
    });
    store1.commitTurn({
      sessionId: 'osmat_branch_fixture',
      title: '多分支与长输出测试 🚀',
      modelId: 'anthropic/claude-opus-4-6',
      harnessMode: 'auto',
      cancelled: false,
      updatedAt: now,
      lastAccessedAt: now,
      historyCount: 2,
      entrySeqStart: 0,
      newEntries: branchEntries,
      historySeqStart: 0,
      newHistoryItems: [
        { id: 'h1', role: 'user', kind: 'message', text: '根问题 🧪', content: '根问题 🧪', timestamp: now },
        { id: 'h2', role: 'tool', kind: 'tool', toolName: 'shell', label: 'shell', text: longOutput, content: longOutput, timestamp: now },
      ],
    });
    store1.createSession({
      sessionId: 'osmat_legacy_flat',
      cwd: wsDir,
      title: '旧版扁平条目',
      modelId: 'anthropic/claude-opus-4-6',
      harnessMode: 'auto',
      cancelled: false,
      createdAt: now,
      updatedAt: now,
      lastAccessedAt: now,
      historyCount: 0,
    });
    store1.commitTurn({
      sessionId: 'osmat_legacy_flat',
      title: '旧版扁平条目',
      modelId: 'anthropic/claude-opus-4-6',
      harnessMode: 'auto',
      cancelled: false,
      updatedAt: now,
      lastAccessedAt: now,
      historyCount: 2,
      entrySeqStart: 0,
      newEntries: legacyFlatEntries,
      historySeqStart: 0,
      newHistoryItems: [
        { id: 'lh1', role: 'user', kind: 'message', text: '旧版扁平消息 1', content: '旧版扁平消息 1', timestamp: now },
        { id: 'lh2', role: 'assistant', kind: 'message', text: '旧版扁平回复 2 ✅', content: '旧版扁平回复 2 ✅', timestamp: now },
      ],
    });
    store1.close();

    const store2 = new AcpSessionStore(dataDir);
    const loadedBranch = store2.loadSession('osmat_branch_fixture')!;
    expect(loadedBranch.entries).toEqual(branchEntries);
    expect(loadedBranch.entries[3]!.content).toBe(longOutput);
    expect(loadedBranch.history[1]!.content).toBe(longOutput);

    const loadedLegacy = store2.loadSession('osmat_legacy_flat')!;
    expect(loadedLegacy.entries).toEqual(legacyFlatEntries);
    expect(loadedLegacy.history[1]!.content).toBe('旧版扁平回复 2 ✅');
    store2.close();

    // Corrupt DB quarantine & clean recovery
    const corruptDir = await mkdtemp(join(tmpdir(), 'osmat-acp-corrupt-'));
    cleanups.push(() => rm(corruptDir, { recursive: true, force: true }));
    writeFileSync(join(corruptDir, 'osmat-acp-sessions.db'), 'NOT_A_VALID_SQLITE_DATABASE_HEADER', 'utf8');
    const recoveredStore = new AcpSessionStore(corruptDir);
    expect(recoveredStore.listSessions()).toEqual([]);
    recoveredStore.close();

    // Volatile mode without dataDir does not touch disk
    const volatileAcp = new OsmatAcpServer(DEFAULT_DIY_PROFILE);
    cleanups.push(() => volatileAcp.dispose());
    const vNew = parseLast(await volatileAcp.handleRpcLine(rpc(1, 'session/new', {})));
    expect((vNew.result as { sessionId: string }).sessionId).toMatch(/^osmat_/);
  });

  it('upserts existing session metadata without cascading child deletion', async () => {
    const { dataDir, wsDir } = await makeTempDirs();
    const updatedWsDir = await mkdtemp(join(tmpdir(), 'osmat-acp-upsert-ws2-'));
    cleanups.push(() => rm(updatedWsDir, { recursive: true, force: true }));

    const createdAt = '2026-12-28T10:00:00.000Z';
    const commitAt = '2026-12-28T10:05:00.000Z';
    const upsertAt = '2026-12-28T10:10:00.000Z';
    const store = new AcpSessionStore(dataDir);
    cleanups.push(async () => {
      store.close();
    });

    store.createSession({
      sessionId: 'osmat_1',
      cwd: wsDir,
      title: 'Original title',
      modelId: 'anthropic/claude-opus-4-6',
      harnessMode: 'auto',
      cancelled: false,
      createdAt,
      updatedAt: createdAt,
      lastAccessedAt: createdAt,
      historyCount: 0,
    });
    store.commitTurn({
      sessionId: 'osmat_1',
      title: 'Committed title',
      modelId: 'anthropic/claude-opus-4-6',
      harnessMode: 'auto',
      cancelled: false,
      updatedAt: commitAt,
      lastAccessedAt: commitAt,
      historyCount: 2,
      entrySeqStart: 0,
      newEntries: [
        { id: 'e1', parentId: null, timestamp: commitAt, kind: 'user', harnessMode: 'pi-sovereign', content: 'Hello' },
        { id: 'e2', parentId: 'e1', timestamp: commitAt, kind: 'assistant', harnessMode: 'pi-sovereign', content: 'World' },
      ],
      historySeqStart: 0,
      newHistoryItems: [
        { id: 'h1', role: 'user', kind: 'message', text: 'Hello', content: 'Hello', timestamp: commitAt },
        { id: 'h2', role: 'assistant', kind: 'message', text: 'World', content: 'World', timestamp: commitAt },
      ],
    });

    // Re-calling createSession on an existing sessionId with historyCount: 0 must not wipe child rows or createdAt
    store.createSession({
      sessionId: 'osmat_1',
      cwd: updatedWsDir,
      title: 'Updated title',
      modelId: 'openai/gpt-5.4',
      harnessMode: 'pi-sovereign',
      cancelled: true,
      createdAt: upsertAt,
      updatedAt: upsertAt,
      lastAccessedAt: upsertAt,
      historyCount: 0,
    });

    const listed = store.listSessions();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toEqual({
      sessionId: 'osmat_1',
      cwd: updatedWsDir,
      title: 'Updated title',
      modelId: 'openai/gpt-5.4',
      harnessMode: 'pi-sovereign',
      cancelled: true,
      createdAt,
      updatedAt: upsertAt,
      lastAccessedAt: upsertAt,
      historyCount: 2,
    });

    const loaded = store.loadSession('osmat_1');
    expect(loaded).toBeDefined();
    expect(loaded!.createdAt).toBe(createdAt);
    expect(loaded!.entries).toHaveLength(2);
    expect(loaded!.history).toHaveLength(2);
    expect(loaded!.historyCount).toBe(2);
  });

  it('filters listSessions strictly by case-sensitive osmat_ prefix and orders by updatedAt DESC', async () => {
    const { dataDir, wsDir } = await makeTempDirs();
    const store = new AcpSessionStore(dataDir);
    cleanups.push(async () => {
      store.close();
    });

    const seed = (sessionId: string, updatedAt: string) => {
      store.createSession({
        sessionId,
        cwd: wsDir,
        title: sessionId,
        modelId: 'anthropic/claude-opus-4-6',
        harnessMode: 'auto',
        cancelled: false,
        createdAt: updatedAt,
        updatedAt,
        lastAccessedAt: updatedAt,
        historyCount: 0,
      });
    };

    seed('osmat_older', '2026-12-28T09:00:00.000Z');
    seed('osmatX999', '2026-12-28T09:01:00.000Z');
    seed('osmat-1', '2026-12-28T09:02:00.000Z');
    seed('OSMAT_1', '2026-12-28T09:03:00.000Z');
    seed('osmat`1', '2026-12-28T09:04:00.000Z');
    seed('osmat', '2026-12-28T09:05:00.000Z');
    seed('osmat_newer', '2026-12-28T09:06:00.000Z');

    const listed = store.listSessions();
    expect(listed.map((s) => s.sessionId)).toEqual(['osmat_newer', 'osmat_older']);
  });
});

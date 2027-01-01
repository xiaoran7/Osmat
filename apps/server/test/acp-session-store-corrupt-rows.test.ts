import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionTreeEntry } from '@osmat/protocol';
import { DEFAULT_DIY_PROFILE } from '@osmat/plugins';
import { OsmatAcpServer } from '../src/acp-server.js';
import { AcpSessionStore, type AcpHistoryItem } from '../src/acp-session-store.js';
import { tryLoadNodeSqlite } from '../src/product-sqlite-schema.js';

function rpc(id: number, method: string, params: Record<string, unknown> = {}): string {
  return JSON.stringify({ jsonrpc: '2.0', id, method, params });
}

function parseLast(lines: string[]): Record<string, unknown> {
  return JSON.parse(lines.at(-1)!) as Record<string, unknown>;
}

function seedTurn(store: AcpSessionStore, sessionId: string, cwd: string, label: string): void {
  const now = '2026-12-27T08:00:00.000Z';
  store.createSession({
    sessionId,
    cwd,
    title: `会话 ${label}`,
    modelId: 'anthropic/claude-opus-4-6',
    harnessMode: 'auto',
    cancelled: false,
    createdAt: now,
    updatedAt: now,
    lastAccessedAt: now,
    historyCount: 0,
  });

  const newEntries: SessionTreeEntry[] = [
    {
      id: `entry_u_${label}`,
      parentId: null,
      timestamp: now,
      kind: 'user',
      harnessMode: 'pi-sovereign',
      content: `你好 ${label} 🚀`,
    },
    {
      id: `entry_a_${label}`,
      parentId: `entry_u_${label}`,
      timestamp: now,
      kind: 'assistant',
      harnessMode: 'pi-sovereign',
      content: `回复 ${label} ✅`,
    },
  ];

  const newHistoryItems: AcpHistoryItem[] = [
    {
      id: `hist_u_${label}`,
      role: 'user',
      kind: 'user_message',
      content: `你好 ${label} 🚀`,
      timestamp: now,
    },
    {
      id: `hist_a_${label}`,
      role: 'assistant',
      kind: 'message',
      content: `回复 ${label} ✅`,
      timestamp: now,
    },
  ];

  store.commitTurn({
    sessionId,
    title: `会话 ${label}`,
    modelId: 'anthropic/claude-opus-4-6',
    harnessMode: 'auto',
    cancelled: false,
    updatedAt: now,
    lastAccessedAt: now,
    historyCount: newHistoryItems.length,
    entrySeqStart: 0,
    newEntries,
    historySeqStart: 0,
    newHistoryItems,
  });
}

function mutateDb(dbPath: string, sql: string, ...params: unknown[]): void {
  const sqlite = tryLoadNodeSqlite();
  if (!sqlite) throw new Error('node:sqlite unavailable');
  const db = new sqlite.DatabaseSync(dbPath);
  try {
    db.prepare(sql).run(...params);
  } finally {
    db.close();
  }
}

describe('AcpSessionStore strict corruption handling on malformed rows and count mismatch', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function makeTempDirs(): Promise<{ dataDir: string; wsDir: string; dbPath: string }> {
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-acp-corrupt-row-'));
    const wsDir = await mkdtemp(join(tmpdir(), 'osmat-acp-corrupt-ws-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    cleanups.push(() => rm(wsDir, { recursive: true, force: true }));
    return { dataDir, wsDir, dbPath: join(dataDir, 'osmat-acp-sessions.db') };
  }

  it('throws explicit corruption error on malformed acp_session_history.item_json and preserves RPC -32603 without polluting cache', async () => {
    if (!tryLoadNodeSqlite()) return;
    const { dataDir, wsDir, dbPath } = await makeTempDirs();
    const corruptSid = 'osmat_corrupt_hist_1';
    const healthySid = 'osmat_healthy_hist_1';

    const seed = new AcpSessionStore(dataDir);
    seedTurn(seed, corruptSid, wsDir, '损坏历史');
    seedTurn(seed, healthySid, wsDir, '健康会话');
    seed.close();

    mutateDb(
      dbPath,
      'UPDATE acp_session_history SET item_json = ? WHERE session_id = ? AND seq = 1',
      '{truncated-json',
      corruptSid,
    );

    const store = new AcpSessionStore(dataDir);
    cleanups.push(() => { store.close(); });
    expect(() => store.loadSession(corruptSid)).toThrowError(
      new RegExp(`${corruptSid}.*acp_session_history.*1|acp_session_history.*${corruptSid}.*1`),
    );
    store.close();

    const acp = new OsmatAcpServer(DEFAULT_DIY_PROFILE, { dataDir });
    cleanups.push(() => acp.dispose());

    // Hydrate healthy session into LRU cache first
    const healthyLoad = parseLast(await acp.handleRpcLine(rpc(1, 'session/load', { sessionId: healthySid })));
    expect(healthyLoad.error).toBeUndefined();
    expect(acp.getSession(healthySid)).toBeDefined();

    // All RPC methods touching the corrupt session propagate JSON-RPC -32603 with diagnostic details
    for (const [id, method, params] of [
      [2, 'session/load', { sessionId: corruptSid }],
      [3, 'agenthub/history', { sessionId: corruptSid }],
      [4, 'session/cancel', { sessionId: corruptSid }],
      [5, 'session/prompt', { sessionId: corruptSid, prompt: '继续' }],
    ] as const) {
      const res = parseLast(await acp.handleRpcLine(rpc(id, method, { ...params })));
      const err = res.error as { code: number; message: string } | undefined;
      expect(err?.code).toBe(-32603);
      expect(err?.message).toContain(corruptSid);
      expect(err?.message).toContain('acp_session_history');
      expect(err?.message).toContain('1');
    }

    // Corrupt session must not be cached, and healthy cached session must remain intact
    expect(acp.getSession(corruptSid)).toBeUndefined();
    expect(acp.getSession(healthySid)).toBeDefined();

    // agenthub/discover reads metadata only and stays unaffected
    const disc = parseLast(await acp.handleRpcLine(rpc(6, 'agenthub/discover')));
    expect(disc.error).toBeUndefined();
    const discoveredIds = ((disc.result as { sessions: Array<{ sessionId: string }> }).sessions).map((s) => s.sessionId);
    expect(discoveredIds).toContain(healthySid);
    expect(discoveredIds).toContain(corruptSid);
  });

  it('throws explicit corruption error on malformed acp_session_entries.entry_json naming sessionId, table, and seq', async () => {
    if (!tryLoadNodeSqlite()) return;
    const { dataDir, wsDir, dbPath } = await makeTempDirs();
    const sid = 'osmat_corrupt_entry_1';

    const seed = new AcpSessionStore(dataDir);
    seedTurn(seed, sid, wsDir, '损坏条目');
    seed.close();

    mutateDb(
      dbPath,
      'UPDATE acp_session_entries SET entry_json = ? WHERE session_id = ? AND seq = 0',
      '{"id":"broken"',
      sid,
    );

    const store = new AcpSessionStore(dataDir);
    cleanups.push(() => { store.close(); });
    let thrown: unknown;
    try {
      store.loadSession(sid);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    const message = (thrown as Error).message;
    expect(message).toContain(sid);
    expect(message).toContain('acp_session_entries');
    expect(message).toContain('0');
  });

  it('rejects non-object JSON rows (null, array, string, number) in entries and history', async () => {
    if (!tryLoadNodeSqlite()) return;
    const payloads = ['null', '[]', '"str"', '123'] as const;

    for (const table of ['acp_session_entries', 'acp_session_history'] as const) {
      const col = table === 'acp_session_entries' ? 'entry_json' : 'item_json';
      for (let i = 0; i < payloads.length; i += 1) {
        const { dataDir, wsDir, dbPath } = await makeTempDirs();
        const sid = `osmat_nonobj_${table}_${i}`;
        const seed = new AcpSessionStore(dataDir);
        seedTurn(seed, sid, wsDir, `nonobj_${i}`);
        seed.close();

        mutateDb(dbPath, `UPDATE ${table} SET ${col} = ? WHERE session_id = ? AND seq = 0`, payloads[i], sid);

        const store = new AcpSessionStore(dataDir);
        try {
          let thrown: unknown;
          try {
            store.loadSession(sid);
          } catch (err) {
            thrown = err;
          }
          expect(thrown).toBeInstanceOf(Error);
          const msg = (thrown as Error).message;
          expect(msg).toContain(sid);
          expect(msg).toContain(table);
          expect(msg).toContain('0');
        } finally {
          store.close();
        }
      }
    }
  });

  it('throws explicit corruption error when acp_sessions.history_count disagrees with stored acp_session_history rows', async () => {
    if (!tryLoadNodeSqlite()) return;
    const { dataDir, wsDir, dbPath } = await makeTempDirs();
    const sid = 'osmat_count_mismatch_1';

    const seed = new AcpSessionStore(dataDir);
    seedTurn(seed, sid, wsDir, '计数失配');
    seed.close();

    // Stored rows = 1, metadata history_count = 2
    mutateDb(dbPath, 'DELETE FROM acp_session_history WHERE session_id = ? AND seq = 1', sid);

    const store = new AcpSessionStore(dataDir);
    cleanups.push(() => { store.close(); });
    let thrown: unknown;
    try {
      store.loadSession(sid);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    const msg = (thrown as Error).message;
    expect(msg).toContain(sid);
    expect(msg).toContain('acp_session_history');
    expect(msg).toContain('2');
    expect(msg).toContain('1');
  });

  it('preserves valid Chinese and emoji session round-trips and subsequent commitTurn', async () => {
    if (!tryLoadNodeSqlite()) return;
    const { dataDir, wsDir } = await makeTempDirs();
    const sid = 'osmat_valid_cn_emoji_1';

    const store1 = new AcpSessionStore(dataDir);
    seedTurn(store1, sid, wsDir, '中文测试🎯');
    store1.close();

    const store2 = new AcpSessionStore(dataDir);
    cleanups.push(() => { store2.close(); });
    const loaded1 = store2.loadSession(sid);
    expect(loaded1).toBeDefined();
    expect(loaded1?.historyCount).toBe(2);
    expect(loaded1?.entries).toHaveLength(2);
    expect(loaded1?.history).toHaveLength(2);
    expect(loaded1?.history[0]?.content).toBe('你好 中文测试🎯 🚀');
    expect(loaded1?.history[1]?.content).toBe('回复 中文测试🎯 ✅');
    expect(store2.hasNewerHistory(sid, loaded1!.history.length)).toBe(false);

    const turn2At = '2026-12-27T08:05:00.000Z';
    store2.commitTurn({
      sessionId: sid,
      title: '第二轮中文✨',
      modelId: 'anthropic/claude-opus-4-6',
      harnessMode: 'auto',
      cancelled: false,
      updatedAt: turn2At,
      lastAccessedAt: turn2At,
      historyCount: 4,
      entrySeqStart: loaded1!.entries.length,
      newEntries: [
        {
          id: 'entry_u_2',
          parentId: loaded1!.entries.at(-1)!.id,
          timestamp: turn2At,
          kind: 'user',
          harnessMode: 'pi-sovereign',
          content: '第二轮提问 🔍',
        },
        {
          id: 'entry_a_2',
          parentId: 'entry_u_2',
          timestamp: turn2At,
          kind: 'assistant',
          harnessMode: 'pi-sovereign',
          content: '第二轮回答 🎉',
        },
      ],
      historySeqStart: loaded1!.history.length,
      newHistoryItems: [
        { id: 'hist_u_2', role: 'user', kind: 'user_message', content: '第二轮提问 🔍', timestamp: turn2At },
        { id: 'hist_a_2', role: 'assistant', kind: 'message', content: '第二轮回答 🎉', timestamp: turn2At },
      ],
    });

    const loaded2 = store2.loadSession(sid);
    expect(loaded2?.title).toBe('第二轮中文✨');
    expect(loaded2?.historyCount).toBe(4);
    expect(loaded2?.entries).toHaveLength(4);
    expect(loaded2?.history).toHaveLength(4);
    expect(loaded2?.history[3]?.content).toBe('第二轮回答 🎉');
  });
});

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { FileCheckpointRecord, PersistentChatSession } from '@osmat/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProductSqliteEngine, tryLoadNodeSqlite } from '../src/product-sqlite.js';
import { cleanupLegacySessionsFile, type SessionSummaryRow } from '../src/product-sqlite-schema.js';

describe('ProductSqliteEngine legacy migration idempotency, optional bindings, and lock timeout', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('runs legacy JSON migration strictly once even when legacy files survive on disk', async () => {
    if (!tryLoadNodeSqlite()) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-sqlite-oneshot-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const legacySession = {
      sessionId: 'sess_legacy_1',
      title: 'Legacy Title',
      pinned: false,
      archived: false,
      workspaceLabel: 'legacy-ws',
      modelId: 'openai/gpt-5.4',
      harnessMode: 'auto',
      executionPlane: 'hybrid-auto',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      todos: [],
      entries: [],
    };
    const legacySessionsJson = JSON.stringify([legacySession]);
    writeFileSync(join(dataDir, 'product-sessions.json'), legacySessionsJson, 'utf8');
    writeFileSync(join(dataDir, 'product-settings.json'), JSON.stringify({ theme: 'legacy-dark' }), 'utf8');
    writeFileSync(join(dataDir, 'product-skills.json'), JSON.stringify([{ id: 'sk_legacy', name: 'Legacy' }]), 'utf8');
    mkdirSync(join(dataDir, 'sessions'), { recursive: true });
    writeFileSync(join(dataDir, 'sessions', 'sess_legacy_1.json'), JSON.stringify(legacySession), 'utf8');

    // First boot migrates legacy files and removes product-sessions.json
    const engine1 = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    expect(engine1.getSessionMeta('sess_legacy_1')?.title).toBe('Legacy Title');
    expect(engine1.getKvJson<{ theme: string }>('settings')?.theme).toBe('legacy-dark');
    expect(existsSync(join(dataDir, 'product-sessions.json'))).toBe(false);

    // Mutate live SQLite rows
    const liveMeta = engine1.getSessionMeta('sess_legacy_1')!;
    engine1.scheduleUpdateSessionMeta({ ...liveMeta, title: 'Live Updated Title', updatedAt: '2026-02-01T00:00:00Z' });
    engine1.setKvJson('settings', { theme: 'live-light' });
    engine1.flushSync();
    engine1.close();

    // Simulate surviving product-sessions.json (e.g. unlink failed on Windows) alongside other leftover legacy files
    writeFileSync(join(dataDir, 'product-sessions.json'), legacySessionsJson, 'utf8');

    // Second boot must NOT re-import or overwrite live SQLite rows, and should clean up the leftover file
    const engine2 = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    cleanups.push(async () => { engine2.close(); });
    expect(engine2.getSessionMeta('sess_legacy_1')?.title).toBe('Live Updated Title');
    expect(engine2.getKvJson<{ theme: string }>('settings')?.theme).toBe('live-light');
    expect(existsSync(join(dataDir, 'product-sessions.json'))).toBe(false);
  });

  it('falls back to renaming leftover product-sessions.json when rmSync cannot unlink it', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-sqlite-cleanup-fallback-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    // A non-empty directory at product-sessions.json causes non-recursive rmSync to throw EISDIR,
    // exercising the rename fallback cleanly across POSIX/Windows without mocks.
    const stuckPath = join(dataDir, 'product-sessions.json');
    mkdirSync(stuckPath, { recursive: true });
    writeFileSync(join(stuckPath, 'marker'), 'keep', 'utf8');

    expect(cleanupLegacySessionsFile(dataDir)).toBe(true);
    expect(existsSync(stuckPath)).toBe(false);
    expect(existsSync(`${stuckPath}.migrated`)).toBe(true);
  });

  it('coalesces undefined optional fields during partial legacy migration and session meta updates', async () => {
    if (!tryLoadNodeSqlite()) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-sqlite-partial-bind-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    // Partial legacy session omitting optional fields that previously caused ERR_INVALID_ARG_TYPE
    writeFileSync(
      join(dataDir, 'product-sessions.json'),
      JSON.stringify([
        {
          sessionId: 'sess_partial',
          entries: [{ content: 'legacy entry without id or kind' }],
        },
      ]),
      'utf8',
    );
    writeFileSync(
      join(dataDir, 'product-checkpoints.json'),
      JSON.stringify([
        {
          checkpointId: 'cp_partial',
          existedBefore: true,
        },
      ]),
      'utf8',
    );

    const engine = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    cleanups.push(async () => { engine.close(); });

    const meta = engine.getSessionMeta('sess_partial');
    expect(meta).toBeDefined();
    expect(meta?.title).toBe('新建对话');
    expect(meta?.workspaceLabel).toBe('.osmat-workspace');
    expect(meta?.agentId).toBe('osmat');
    expect(meta?.strengthProfile).toBe('auto');
    expect(meta?.effort).toBe('');
    expect(meta?.modelId).toBe('');
    expect(meta?.harnessMode).toBe('auto');
    expect(meta?.executionPlane).toBe('hybrid-auto');
    expect(meta?.createdAt).toBe('');
    expect(meta?.updatedAt).toBe('');
    expect(engine.getSessionEntries('sess_partial')).toHaveLength(1);

    const checkpoints = engine.listCheckpointsMeta();
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]).toMatchObject({
      checkpointId: 'cp_partial',
      sessionId: '',
      filePath: '',
      existedBefore: true,
      additions: 0,
      deletions: 0,
      diffPatch: '',
      createdAt: '',
    });

    // scheduleUpdateSessionMeta & scheduleCreateSession with undefined optional fields also succeed
    engine.scheduleUpdateSessionMeta({
      sessionId: 'sess_partial',
      pinned: true,
      archived: false,
      todos: [],
    } as unknown as SessionSummaryRow);
    engine.scheduleCreateSession({
      sessionId: 'sess_partial_direct',
      entries: [],
      todos: [],
    } as unknown as PersistentChatSession);
    engine.scheduleAddCheckpoint(
      { checkpointId: 'cp_partial_direct', existedBefore: false } as unknown as FileCheckpointRecord,
      100,
    );
    engine.flushSync();

    expect(engine.getSessionMeta('sess_partial')?.pinned).toBe(true);
    expect(engine.getSessionMeta('sess_partial_direct')?.workspaceLabel).toBe('.osmat-workspace');
    expect(engine.checkpointExists('cp_partial_direct')).toBe(true);
  });

  it('waits for a short concurrent write lock during startup because busy_timeout runs before WAL mode', async () => {
    if (!tryLoadNodeSqlite()) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-sqlite-lock-wait-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    const dbPath = join(dataDir, 'osmat-product.db');

    const lockWorkerCode = `
      const { workerData, parentPort } = require('node:worker_threads');
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(workerData.dbPath);
      db.exec('CREATE TABLE IF NOT EXISTS _lock_probe (id INTEGER)');
      db.exec('BEGIN EXCLUSIVE');
      db.exec('INSERT INTO _lock_probe VALUES (1)');
      parentPort.postMessage('locked');
      const until = Date.now() + 150;
      while (Date.now() < until) {}
      db.exec('COMMIT');
      db.close();
    `;
    const worker = new Worker(lockWorkerCode, { eval: true, workerData: { dbPath } });
    await new Promise<void>((resolve, reject) => {
      worker.once('message', () => resolve());
      worker.once('error', reject);
    });

    const startedAt = Date.now();
    const engine = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    const elapsedMs = Date.now() - startedAt;
    cleanups.push(async () => { engine.close(); });
    await new Promise<void>((resolve) => {
      worker.once('exit', () => resolve());
    });

    expect(elapsedMs).toBeGreaterThanOrEqual(80);
    const internal = engine as unknown as {
      db: { prepare: (sql: string) => { get: () => Record<string, unknown> | undefined } };
    };
    expect(Number(internal.db.prepare('PRAGMA busy_timeout').get()?.timeout)).toBe(5000);
    expect(String(internal.db.prepare('PRAGMA journal_mode').get()?.journal_mode).toLowerCase()).toBe('wal');
  });

  it('quarantines page-level session_entries corruption on boot via PRAGMA quick_check(1) without re-importing legacy JSON', async () => {
    if (!tryLoadNodeSqlite()) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-sqlite-page-corrupt-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const seed = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    const marker = 'PAGE_CORRUPT_TARGET_ENTRY_MARKER_12';
    const entries = Array.from({ length: 16 }, (_, idx) => ({
      id: `entry_${idx}`,
      kind: 'user' as const,
      role: 'user' as const,
      content: `${idx === 12 ? marker : 'padding'}_${'x'.repeat(2048)}`,
      createdAt: '2026-01-01T00:00:00Z',
    }));
    seed.scheduleCreateSession({
      sessionId: 'sess_page_corrupt',
      title: 'Page Corrupt Seed',
      pinned: false,
      archived: false,
      workspaceLabel: 'ws',
      modelId: 'openai/gpt-5.4',
      harnessMode: 'auto',
      executionPlane: 'hybrid-auto',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      todos: [],
      entries,
    });
    seed.flushSync();
    seed.close();

    // Place a stale legacy JSON file to confirm quarantine skips legacy auto-import
    writeFileSync(
      join(dataDir, 'product-sessions.json'),
      JSON.stringify([{ sessionId: 'sess_stale_legacy', title: 'Stale Legacy', entries: [], todos: [] }]),
      'utf8',
    );

    const dbPath = join(dataDir, 'osmat-product.db');
    const raw = readFileSync(dbPath);
    const rawPageSize = raw.readUInt16BE(16);
    const pageSize = rawPageSize === 1 ? 65536 : rawPageSize;
    const markerOffset = raw.indexOf(Buffer.from(marker, 'utf8'));
    expect(markerOffset).toBeGreaterThan(pageSize);
    const corruptPageIndex = Math.floor(markerOffset / pageSize);
    expect(corruptPageIndex).toBeGreaterThan(0);

    // Corrupt only the B-tree page header of the session_entries leaf page (leaving page 1 intact)
    raw.fill(0xff, corruptPageIndex * pageSize, corruptPageIndex * pageSize + 16);
    writeFileSync(dbPath, raw);

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const recovered = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    cleanups.push(async () => { recovered.close(); });

    const backups = readdirSync(dataDir).filter((f) => f.startsWith('osmat-product.db.corrupt.'));
    expect(backups).toHaveLength(1);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining(backups[0]!));
    expect(recovered.listSessionMeta(true)).toHaveLength(0);
    expect(existsSync(join(dataDir, 'product-sessions.json'))).toBe(true);

    recovered.setKvJson('health', { ok: true });
    recovered.flushSync();
    expect(recovered.getKvJson<{ ok: boolean }>('health')).toEqual({ ok: true });
  });

  it('handles duplicate entry IDs and non-object entries idempotently during legacy JSON upgrade', async () => {
    if (!tryLoadNodeSqlite()) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-sqlite-dup-legacy-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    writeFileSync(
      join(dataDir, 'product-sessions.json'),
      JSON.stringify([
        {
          sessionId: 'sess_dup_legacy',
          title: 'Duplicate Legacy Session',
          entries: [
            null,
            42,
            'bad-entry',
            ['nested-array'],
            { id: 'dup_1', kind: 'user', content: 'first duplicate alpha' },
            { id: 'dup_1', kind: 'user', content: 'second duplicate omega' },
            { id: 'e_valid', kind: 'assistant', content: 'valid reply gamma' },
          ],
          todos: [],
        },
      ]),
      'utf8',
    );

    const engine = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    cleanups.push(async () => { engine.close(); });

    const meta = engine.getSessionMeta('sess_dup_legacy');
    expect(meta).toBeDefined();
    expect(meta?.entryCount).toBe(3);
    expect(meta?.lastPreview).toContain('valid reply gamma');

    const entries = engine.getSessionEntries('sess_dup_legacy');
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ id: 'dup_1', content: 'second duplicate omega' });
    expect(entries[1]).toMatchObject({ id: 'e_valid', content: 'valid reply gamma' });

    expect(engine.searchSessions('omega').map((h) => h.sessionId)).toContain('sess_dup_legacy');
    expect(engine.searchSessions('alpha')).toHaveLength(0);
  });

  it('isolates malformed and non-object payload_json rows in getSessionEntries and warns on malformed kv_store JSON', async () => {
    if (!tryLoadNodeSqlite()) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-sqlite-row-isolate-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const engine = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    cleanups.push(async () => { engine.close(); });

    engine.scheduleCreateSession({
      sessionId: 'sess_isolate',
      title: 'Isolation Session',
      pinned: false,
      archived: false,
      workspaceLabel: 'ws',
      modelId: 'openai/gpt-5.4',
      harnessMode: 'auto',
      executionPlane: 'hybrid-auto',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      todos: [],
      entries: [
        { id: 'e0', kind: 'user', role: 'user', content: 'first valid', createdAt: '2026-01-01T00:00:00Z' },
        { id: 'e1', kind: 'assistant', role: 'assistant', content: 'to be corrupted', createdAt: '2026-01-01T00:00:01Z' },
        { id: 'e2', kind: 'user', role: 'user', content: 'non-object array', createdAt: '2026-01-01T00:00:02Z' },
        { id: 'e3', kind: 'assistant', role: 'assistant', content: 'last valid', createdAt: '2026-01-01T00:00:03Z' },
      ],
    });
    engine.flushSync();

    const internal = engine as unknown as {
      db: { prepare: (sql: string) => { run: (...args: unknown[]) => unknown } };
    };
    internal.db.prepare(`UPDATE session_entries SET payload_json = ? WHERE session_id = ? AND entry_id = ?`).run('private-history', 'sess_isolate', 'e1');
    internal.db.prepare(`UPDATE session_entries SET payload_json = ? WHERE session_id = ? AND entry_id = ?`).run('["not-an-object"]', 'sess_isolate', 'e2');
    internal.db.prepare(`INSERT OR REPLACE INTO kv_store (k, v) VALUES (?, ?)`).run('broken_kv', 'private-settings');

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const entries = engine.getSessionEntries('sess_isolate');
    expect(entries).toHaveLength(2);
    expect(entries.map((e) => e.id)).toEqual(['e0', 'e3']);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('[product-sqlite] Malformed payload_json for session "sess_isolate"'));

    expect(engine.getKvJson('broken_kv')).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('[product-sqlite] Malformed kv_store JSON for key "broken_kv"'));
    expect(warnSpy.mock.calls.flat().join('\n')).not.toMatch(/private-history|private-settings/);
  });

  it('rebuilds FTS5 index and backfills has_branches for populated user_version = 0 databases', async () => {
    const sqliteMod = tryLoadNodeSqlite();
    if (!sqliteMod) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-sqlite-v0-populated-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    const dbPath = join(dataDir, 'osmat-product.db');

    const raw = new sqliteMod.DatabaseSync(dbPath);
    try {
      raw.exec(`
        CREATE TABLE sessions (
          session_id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          pinned INTEGER NOT NULL DEFAULT 0,
          archived INTEGER NOT NULL DEFAULT 0,
          workspace_label TEXT NOT NULL DEFAULT '.osmat-workspace',
          workspace_path TEXT,
          agent_id TEXT NOT NULL DEFAULT 'osmat',
          strength_profile TEXT NOT NULL DEFAULT 'auto',
          model_id TEXT NOT NULL DEFAULT '',
          harness_mode TEXT NOT NULL DEFAULT 'auto',
          execution_plane TEXT NOT NULL DEFAULT 'hybrid-auto',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          parent_session_id TEXT,
          branched_from_entry_id TEXT,
          todos_json TEXT NOT NULL DEFAULT '[]',
          entry_count INTEGER NOT NULL DEFAULT 0,
          last_preview TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE session_entries (
          row_id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          entry_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          kind TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          UNIQUE (session_id, entry_id)
        );
      `);
      raw.prepare(
        `INSERT INTO sessions (session_id, title, created_at, updated_at, entry_count, last_preview)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run('sess_v0_linear', 'Unversioned Linear Title', '2026-01-01T00:00:00Z', '2026-01-01T00:00:02Z', 2, 'linear reply');
      raw.prepare(
        `INSERT INTO sessions (session_id, title, created_at, updated_at, entry_count, last_preview)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run('sess_v0_branched', 'Unversioned Branched Title', '2026-01-01T00:00:00Z', '2026-01-01T00:00:03Z', 3, 'branch b');

      const insertEntry = raw.prepare(
        `INSERT INTO session_entries (session_id, entry_id, seq, kind, payload_json) VALUES (?, ?, ?, ?, ?)`,
      );
      insertEntry.run('sess_v0_linear', 'lin_1', 0, 'user', JSON.stringify({ id: 'lin_1', parentId: null, kind: 'user', content: 'quantum nebula prompt' }));
      insertEntry.run('sess_v0_linear', 'lin_2', 1, 'assistant', JSON.stringify({ id: 'lin_2', parentId: 'lin_1', kind: 'assistant', content: 'linear reply' }));
      insertEntry.run('sess_v0_branched', 'br_root', 0, 'user', JSON.stringify({ id: 'br_root', parentId: null, kind: 'user', content: 'forked root prompt' }));
      insertEntry.run('sess_v0_branched', 'br_a', 1, 'assistant', JSON.stringify({ id: 'br_a', parentId: 'br_root', kind: 'assistant', content: 'branch alpha cobalt' }));
      insertEntry.run('sess_v0_branched', 'br_b', 2, 'assistant', JSON.stringify({ id: 'br_b', parentId: 'br_root', kind: 'assistant', content: 'branch beta crimson' }));
      raw.exec('PRAGMA user_version = 0;');
    } finally {
      raw.close();
    }

    const engine = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    cleanups.push(async () => { engine.close(); });

    const internal = engine as unknown as {
      db: { prepare: (sql: string) => { get: () => Record<string, unknown> | undefined } };
    };
    expect(Number(internal.db.prepare('PRAGMA user_version').get()?.user_version)).toBe(14);
    expect(Number(internal.db.prepare('SELECT COUNT(*) AS cnt FROM session_fts_map').get()?.cnt)).toBeGreaterThan(0);
    expect(Number(internal.db.prepare('SELECT COUNT(*) AS cnt FROM session_title_fts_map').get()?.cnt)).toBe(2);

    expect(engine.searchSessions('nebula').map((h) => h.sessionId)).toEqual(['sess_v0_linear']);
    expect(engine.searchSessions('crimson').map((h) => h.sessionId)).toEqual(['sess_v0_branched']);
    expect(engine.searchSessions('Unversioned Linear').map((h) => h.sessionId)).toEqual(['sess_v0_linear']);

    expect(engine.getSessionMeta('sess_v0_linear')?.hasBranches).toBe(false);
    expect(engine.getSessionMeta('sess_v0_branched')?.hasBranches).toBe(true);
  });

  it('clears stale FTS map rows and rebuilds cleanly for sqlite3 .dump restored user_version = 0 databases', async () => {
    const sqliteMod = tryLoadNodeSqlite();
    if (!sqliteMod) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-sqlite-v0-dump-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const seed = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    seed.scheduleCreateSession({
      sessionId: 'sess_dump_linear',
      title: 'Dump Restored Session',
      pinned: false,
      archived: false,
      workspaceLabel: 'ws',
      modelId: 'openai/gpt-5.4',
      harnessMode: 'auto',
      executionPlane: 'hybrid-auto',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:01Z',
      todos: [],
      entries: [
        { id: 'd_1', parentId: null, kind: 'user', role: 'user', content: 'solstice archive token', timestamp: '2026-01-01T00:00:00Z', harnessMode: 'pi-sovereign' },
        { id: 'd_2', parentId: 'd_1', kind: 'assistant', role: 'assistant', content: 'restored reply', timestamp: '2026-01-01T00:00:01Z', harnessMode: 'pi-sovereign' },
      ],
    });
    seed.flushSync();
    seed.close();

    // Simulate a sqlite3 .dump restore: user_version resets to 0, has_branches defaults to 1,
    // session_fts is missing/empty, and stale rows remain in session_fts_map / session_title_fts_map.
    const raw = new sqliteMod.DatabaseSync(join(dataDir, 'osmat-product.db'));
    try {
      raw.exec(`
        DROP TABLE IF EXISTS session_fts;
        DELETE FROM session_fts_map;
        DELETE FROM session_title_fts_map;
        INSERT INTO session_fts_map (fts_rowid, session_id) VALUES (99999, 'sess_ghost_stale');
        INSERT INTO session_title_fts_map (session_id, fts_rowid) VALUES ('sess_dump_linear', -99999);
        UPDATE sessions SET has_branches = 1 WHERE session_id = 'sess_dump_linear';
        PRAGMA user_version = 0;
      `);
    } finally {
      raw.close();
    }

    const engine = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    cleanups.push(async () => { engine.close(); });

    const internal = engine as unknown as {
      db: { prepare: (sql: string) => { get: () => Record<string, unknown> | undefined } };
    };
    expect(Number(internal.db.prepare('PRAGMA user_version').get()?.user_version)).toBe(14);
    expect(
      internal.db.prepare("SELECT 1 AS found FROM session_fts_map WHERE session_id = 'sess_ghost_stale'").get(),
    ).toBeUndefined();
    expect(Number(internal.db.prepare('SELECT COUNT(*) AS cnt FROM session_title_fts_map').get()?.cnt)).toBe(1);
    expect(engine.searchSessions('solstice').map((h) => h.sessionId)).toEqual(['sess_dump_linear']);
    expect(engine.getSessionMeta('sess_dump_linear')?.hasBranches).toBe(false);
  });

  it('keeps empty user_version = 0 databases fast and empty without populating FTS maps', async () => {
    const sqliteMod = tryLoadNodeSqlite();
    if (!sqliteMod) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-sqlite-v0-empty-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const engine = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    cleanups.push(async () => { engine.close(); });

    const internal = engine as unknown as {
      db: { prepare: (sql: string) => { get: () => Record<string, unknown> | undefined } };
    };
    expect(Number(internal.db.prepare('PRAGMA user_version').get()?.user_version)).toBe(14);
    expect(Number(internal.db.prepare('SELECT COUNT(*) AS cnt FROM session_fts_map').get()?.cnt)).toBe(0);
    expect(Number(internal.db.prepare('SELECT COUNT(*) AS cnt FROM session_title_fts_map').get()?.cnt)).toBe(0);
    expect(engine.listSessionMeta(true)).toEqual([]);
    expect(engine.searchSessions('anything')).toEqual([]);
  });
});

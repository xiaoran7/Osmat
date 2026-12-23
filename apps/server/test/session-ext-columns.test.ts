import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionTreeEntry } from '@osmat/protocol';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { ProductStore } from '../src/product-store.js';
import { tryLoadNodeSqlite } from '../src/product-sqlite.js';

const V5_SESSIONS_AND_KV_SQL = `
  CREATE TABLE sessions (
    session_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0,
    archived INTEGER NOT NULL DEFAULT 0,
    workspace_label TEXT NOT NULL DEFAULT '.osmat-workspace',
    workspace_path TEXT,
    agent_id TEXT NOT NULL DEFAULT 'osmat',
    strength_profile TEXT NOT NULL DEFAULT 'auto',
    effort TEXT NOT NULL DEFAULT '',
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
  CREATE TABLE kv_store (
    k TEXT PRIMARY KEY,
    v TEXT NOT NULL
  );
  PRAGMA user_version = 5;
`;

describe('sessions table active_leaf_id & allowed_tools_json migration', () => {
  const tempDirs: string[] = [];
  const activeServers: OsmatServerHandle[] = [];

  afterEach(async () => {
    while (activeServers.length > 0) await activeServers.pop()!.shutdown();
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('migrates v5 session_ext_map into sessions columns, bumps user_version to 6, and ignores orphaned IDs', () => {
    const sqliteMod = tryLoadNodeSqlite();
    if (!sqliteMod) return;

    const dir = makeTempDir('osmat-v5-migrate-');
    const dbPath = join(dir, 'osmat-product.db');
    const now = new Date().toISOString();

    const rawDb = new sqliteMod.DatabaseSync(dbPath);
    rawDb.exec(V5_SESSIONS_AND_KV_SQL);
    const insSession = rawDb.prepare(`
      INSERT INTO sessions (session_id, title, created_at, updated_at)
      VALUES (?, ?, ?, ?)
    `);
    insSession.run('sess_str', 'String Leaf', now, now);
    insSession.run('sess_null', 'Explicit Null Leaf', now, now);
    insSession.run('sess_undef', 'Undefined Leaf', now, now);
    insSession.run('sess_plain', 'No Ext Entry', now, now);

    const legacyExtMap = {
      sess_str: { activeLeafId: '  leaf_42  ', allowedTools: ['exec_shell', 'write_file', 'exec_shell'] },
      sess_null: { activeLeafId: null, allowedTools: [] },
      sess_undef: { allowedTools: ['read_file'] },
      sess_orphan: { activeLeafId: 'leaf_ghost', allowedTools: ['exec_shell'] },
    };
    rawDb.prepare('INSERT INTO kv_store (k, v) VALUES (?, ?)').run('session_ext_map', JSON.stringify(legacyExtMap));
    rawDb.close();

    const store = new ProductStore({ dataDir: dir });
    try {
      const sStr = store.getSession('sess_str');
      expect(sStr?.activeLeafId).toBe('leaf_42');
      expect(sStr?.allowedTools).toEqual(['exec_shell', 'write_file']);

      const sNull = store.getSession('sess_null');
      expect(sNull?.activeLeafId).toBeNull();
      expect(sNull?.allowedTools).toBeUndefined();

      const sUndef = store.getSession('sess_undef');
      expect(sUndef?.activeLeafId).toBeUndefined();
      expect(sUndef?.allowedTools).toEqual(['read_file']);

      const sPlain = store.getSession('sess_plain');
      expect(sPlain?.activeLeafId).toBeUndefined();
      expect(sPlain?.allowedTools).toBeUndefined();
    } finally {
      store.close();
    }

    const verifyDb = new sqliteMod.DatabaseSync(dbPath);
    try {
      expect(Number(verifyDb.prepare('PRAGMA user_version').get()?.user_version)).toBeGreaterThanOrEqual(6);
      expect(verifyDb.prepare("SELECT v FROM kv_store WHERE k = 'session_ext_map'").get()).toBeUndefined();
    } finally {
      verifyDb.close();
    }
  });

  it.each(['{malformed-json', '{"s":{"activeLeafId":"first"},"t":{"allowedTools":42}}'])(
    'rolls back all v5 changes and retains invalid extension data for repair (%s)', raw => {
      const sqliteMod = tryLoadNodeSqlite();
      if (!sqliteMod) return;
      const dir = makeTempDir('osmat-v5-invalid-');
      const dbPath = join(dir, 'osmat-product.db');
      const seed = new sqliteMod.DatabaseSync(dbPath);
      seed.exec(V5_SESSIONS_AND_KV_SQL);
      seed.exec("INSERT INTO sessions (session_id,title,created_at,updated_at) VALUES ('s','old','','')");
      seed.prepare("INSERT INTO kv_store VALUES ('session_ext_map', ?)").run(raw);
      seed.close();
      expect(() => new ProductStore({ dataDir: dir })).toThrow();
      const db = new sqliteMod.DatabaseSync(dbPath);
      try {
        expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(5);
        expect(db.prepare("SELECT v FROM kv_store WHERE k = 'session_ext_map'").get()?.v).toBe(raw);
        expect(db.prepare('PRAGMA table_info(sessions)').all().map(c => c.name)).not.toContain('active_leaf_id');
        db.exec("UPDATE kv_store SET v = '{}' WHERE k = 'session_ext_map'");
      } finally {
        db.close();
      }
      const recovered = new ProductStore({ dataDir: dir });
      try {
        expect(recovered.getSession('s')?.title).toBe('old');
      } finally {
        recovered.close();
      }
    },
  );

  it('executes zero kv_store writes for session_ext_map across all session mutation paths and persists across restarts', async () => {
    const sqliteMod = tryLoadNodeSqlite();
    if (!sqliteMod) return;

    const dir = makeTempDir('osmat-zero-kv-');
    const store = new ProductStore({ dataDir: dir });
    const sqlite = (store as unknown as {
      sqlite: {
        dbPath: string;
        stSetKv: { run: (...args: unknown[]) => unknown };
      };
    }).sqlite;

    const kvWriteKeys: string[] = [];
    const origRun = sqlite.stSetKv.run.bind(sqlite.stSetKv);
    sqlite.stSetKv.run = (...args: unknown[]) => {
      kvWriteKeys.push(String(args[0]));
      return origRun(...args);
    };

    const s1 = store.createSession({ title: 'Active Session' });
    const s2 = store.createSession({ title: 'To Delete' });

    const now = new Date().toISOString();
    store.appendSessionEntriesFast(s1.sessionId, [
      { id: 'e1', kind: 'user', content: 'hello', timestamp: now },
      { id: 'e2', kind: 'assistant', content: 'world', parentId: 'e1', timestamp: now },
    ]);
    expect(store.allowToolInSession(s1.sessionId, 'exec_shell')).toEqual(['exec_shell']);
    expect(store.allowToolInSession(s1.sessionId, 'write_file')).toEqual(['exec_shell', 'write_file']);
    store.updateSession(s1.sessionId, { activeLeafId: null });
    store.updateSession(s1.sessionId, { activeLeafId: 'e1', allowedTools: ['exec_shell', 'read_file'] });
    store.truncateSessionEntries(s1.sessionId, { keepCount: 1 });
    store.deleteSession(s2.sessionId);

    await store.flush();
    expect(kvWriteKeys.filter((k) => k === 'session_ext_map')).toEqual([]);
    expect(kvWriteKeys).toEqual([]);
    store.close();

    // Verify persisted state after restart
    const reopened = new ProductStore({ dataDir: dir });
    try {
      const reloaded = reopened.getSession(s1.sessionId);
      expect(reloaded?.entries.map((e) => e.id)).toEqual(['e1']);
      expect(reloaded?.activeLeafId).toBe('e1');
      expect(reloaded?.allowedTools).toEqual(['exec_shell', 'read_file']);
      expect(reopened.getSession(s2.sessionId)).toBeUndefined();
    } finally {
      reopened.close();
    }

    const rawDb = new sqliteMod.DatabaseSync(join(dir, 'osmat-product.db'));
    try {
      expect(rawDb.prepare("SELECT v FROM kv_store WHERE k = 'session_ext_map'").get()).toBeUndefined();
    } finally {
      rawDb.close();
    }
  });

  it('preserves GET /v1/sessions/:id?branch=active three-state activeLeafId semantics before and after server restart', async () => {
    const dir = makeTempDir('osmat-http-branch-');
    const wsDir = join(dir, 'ws');
    const dataDir = join(dir, 'data');
    mkdirSync(wsDir, { recursive: true });

    const startServer = async () => {
      const srv = await createOsmatServer({ port: 0, workspaceDir: wsDir, dataDir, skipAdbProbe: true });
      activeServers.push(srv);
      const { url } = await srv.start(0);
      return { srv, baseUrl: url };
    };

    const now = new Date().toISOString();
    const entries: SessionTreeEntry[] = [
      { id: 'e1', kind: 'user', content: 'root prompt', timestamp: now },
      { id: 'e2', kind: 'assistant', content: 'branch A', parentId: 'e1', timestamp: now },
      { id: 'e3', kind: 'assistant', content: 'branch B', parentId: 'e1', timestamp: now },
    ];

    const seedStore = new ProductStore({ dataDir });
    const seeded = seedStore.createSession({ title: 'Branch Test', entries });
    await seedStore.flush();
    seedStore.close();
    const sid = seeded.sessionId;

    let { srv, baseUrl } = await startServer();

    const getActive = async (url: string) => {
      const res = await fetch(`${url}/v1/sessions/${sid}?branch=active`);
      expect(res.status).toBe(200);
      return (await res.json()) as {
        session: { activeLeafId?: string | null; allowedTools?: string[]; entries: SessionTreeEntry[] };
      };
    };

    // 1. activeLeafId === undefined -> returns last entry branch ([e1, e3])
    const undefBefore = await getActive(baseUrl);
    expect(undefBefore.session.activeLeafId).toBeUndefined();
    expect(undefBefore.session.entries.map((e) => e.id)).toEqual(['e1', 'e3']);

    await srv.shutdown();
    activeServers.pop();
    ({ srv, baseUrl } = await startServer());

    const undefAfter = await getActive(baseUrl);
    expect(undefAfter.session.activeLeafId).toBeUndefined();
    expect(undefAfter.session.entries.map((e) => e.id)).toEqual(['e1', 'e3']);

    // 2. activeLeafId === null -> returns empty branch ([])
    const patchNull = await fetch(`${baseUrl}/v1/sessions/${sid}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ activeLeafId: null, allowedTools: ['exec_shell'] }),
    });
    expect(patchNull.status).toBe(200);

    const nullBefore = await getActive(baseUrl);
    expect(nullBefore.session.activeLeafId).toBeNull();
    expect(nullBefore.session.entries).toEqual([]);
    expect(nullBefore.session.allowedTools).toEqual(['exec_shell']);

    await srv.shutdown();
    activeServers.pop();
    ({ srv, baseUrl } = await startServer());

    const nullAfter = await getActive(baseUrl);
    expect(nullAfter.session.activeLeafId).toBeNull();
    expect(nullAfter.session.entries).toEqual([]);
    expect(nullAfter.session.allowedTools).toEqual(['exec_shell']);

    // 3. activeLeafId === 'e2' -> returns branch A ([e1, e2])
    const patchLeaf = await fetch(`${baseUrl}/v1/sessions/${sid}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ activeLeafId: 'e2' }),
    });
    expect(patchLeaf.status).toBe(200);

    const leafBefore = await getActive(baseUrl);
    expect(leafBefore.session.activeLeafId).toBe('e2');
    expect(leafBefore.session.entries.map((e) => e.id)).toEqual(['e1', 'e2']);

    await srv.shutdown();
    activeServers.pop();
    ({ srv, baseUrl } = await startServer());

    const leafAfter = await getActive(baseUrl);
    expect(leafAfter.session.activeLeafId).toBe('e2');
    expect(leafAfter.session.entries.map((e) => e.id)).toEqual(['e1', 'e2']);
  });
});

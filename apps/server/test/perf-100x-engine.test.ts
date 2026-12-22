/**
 * Osmat v2.5.0 Performance & Storage Resilience Regression Suite (`perf-100x-engine.test.ts`).
 * Verifies:
 * 1. Embedded SQLite WAL + FTS5 (Chinese + English) + lazy compressed checkpoint blobs + legacy JSON migration
 * 2. HTTP Brotli/Gzip compression, ETag / 304 Not Modified, summary bootstrap, search, pagination & StaticAssetCache
 * 3. SQLite resilience (missing FTS5 LIKE fallback, transient SQLITE_BUSY write preservation, case/separator collisions)
 * 4. Large >50 KiB / >2000-line full checkpoint capture & rollback, plus >8 MiB truncated checkpoint skip
 * Author: Tanner
 */
import { get as httpGet } from 'node:http';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliDecompressSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { StaticAssetCache } from '../src/http-perf.js';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { ProductSqliteEngine, tryLoadNodeSqlite } from '../src/product-sqlite.js';
import { ProductStore } from '../src/product-store.js';
import { NodeWorkspaceOperations } from '../src/workspace-ops.js';
import { runAdaptiveAgentLoop, analyzeTaskPrompt, routeTaskAndModel } from '@osmat/harness';
import { DEFAULT_DIY_PROFILE, getBuiltinModelCatalog } from '@osmat/plugins';
import type { FileCheckpointRecord, PersistentChatSession, SessionTreeEntry, WireTurnRequest, WireTurnResult } from '@osmat/protocol';

const cleanupDirs: string[] = [];
const activeServers: OsmatServerHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    await srv.shutdown().catch(() => {});
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch { /* ignore transient windows handle release */ }
  }
});

describe('Osmat v2.5.0 100x Performance Engine (SQLite WAL + FTS5 + HTTP + Parallel Tools)', () => {
  it('migrates legacy JSON cleanly to SQLite WAL, supports CJK+EN FTS5 search, incremental appends & compressed checkpoint blobs', async () => {
    const dataDir = makeTempDir('osmat-sqlite-mig-');
    const wsDir = makeTempDir('osmat-sqlite-ws-');

    // Seed legacy JSON files prior to SQLite initialization
    const legacySessions: PersistentChatSession[] = [
      {
        sessionId: 'sess_legacy_01',
        title: '性能优化架构讨论',
        pinned: true,
        archived: false,
        workspaceLabel: 'osmat',
        modelId: 'anthropic/claude-opus-4-6',
        harnessMode: 'pi-sovereign',
        executionPlane: 'cloud-hub',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:05:00.000Z',
        todos: [],
        entries: [
          {
            id: 'e1',
            parentId: null,
            timestamp: '2026-12-01T00:00:01.000Z',
            kind: 'user',
            harnessMode: 'pi-sovereign',
            content: '请帮我把数据库升级为原生 SQLite WAL 引擎并支持中文全文检索',
          },
          {
            id: 'e2',
            parentId: 'e1',
            timestamp: '2026-12-01T00:01:00.000Z',
            kind: 'assistant',
            harnessMode: 'pi-sovereign',
            content: 'Completed Brotli compression and FTS5 unicode61 index setup.',
          },
        ],
      },
    ];
    writeFileSync(join(dataDir, 'product-sessions.json'), JSON.stringify(legacySessions), 'utf8');

    const store1 = new ProductStore({ dataDir, workspaceRoot: wsDir });
    try {
      expect(store1.isSqliteEnabled()).toBe(true);

      // Summary list has zero entries loaded
      const summaries = store1.listSessionSummaries(true);
      expect(summaries).toHaveLength(1);
      expect(summaries[0]!.summaryOnly).toBe(true);
      expect(summaries[0]!.entries).toHaveLength(0);
      expect(summaries[0]!.entryCount).toBe(2);

      // Chinese & English FTS5 search
      const zhHits = store1.searchSessions('全文检索', 10);
      expect(zhHits.some((h) => h.sessionId === 'sess_legacy_01')).toBe(true);
      const enHits = store1.searchSessions('Brotli', 10);
      expect(enHits.some((h) => h.sessionId === 'sess_legacy_01')).toBe(true);

      // Fast incremental append + pagination
      const extraEntries: SessionTreeEntry[] = Array.from({ length: 8 }, (_, idx) => ({
        id: `e_extra_${idx}`,
        parentId: idx === 0 ? 'e2' : `e_extra_${idx - 1}`,
        timestamp: `2026-12-01T00:10:0${idx}.000Z`,
        kind: idx % 2 === 0 ? 'user' : 'assistant',
        harnessMode: 'pi-sovereign',
        content: `Incremental turn payload ${idx}`,
      }));
      expect(store1.appendSessionEntriesFast('sess_legacy_01', extraEntries)).toBe(true);
      const page = store1.getSessionPage('sess_legacy_01', { offset: 2, limit: 3 });
      expect(page?.totalEntries).toBe(10);
      expect(page?.session.entries.map((e) => e.id)).toEqual(['e_extra_0', 'e_extra_1', 'e_extra_2']);

      // Large checkpoint blob stored compressed & omitted from metadata list
      const bigBefore = 'const originalLine = "hello";\n'.repeat(600);
      const bigAfter = 'const updatedLine = "world";\n'.repeat(600);
      mkdirSync(join(wsDir, 'src'), { recursive: true });
      writeFileSync(join(wsDir, 'src/demo.ts'), bigAfter, 'utf8');

      const cp: FileCheckpointRecord = {
        checkpointId: 'cp_big_01',
        sessionId: 'sess_legacy_01',
        filePath: 'src/demo.ts',
        existedBefore: true,
        beforeContent: bigBefore,
        afterContent: bigAfter,
        additions: 600,
        deletions: 600,
        diffPatch: '@@ -1 +1 @@\n-old\n+new',
        createdAt: '2026-12-01T00:12:00.000Z',
        rolledBack: false,
      };
      store1.addCheckpoint(cp);
      await store1.flush();

      const listedCps = store1.listCheckpoints('sess_legacy_01');
      expect(listedCps).toHaveLength(1);
      expect(listedCps[0]!.beforeContent).toBe('');
      expect(listedCps[0]!.afterContent).toBe('');
      expect(listedCps[0]!.diffPatch).toContain('-old');

      // Delete session and ensure legacy JSON does NOT resurrect it on restart
      store1.createSession({ sessionId: 'sess_temp_del', title: 'To be deleted' });
      store1.deleteSession('sess_temp_del');
      await store1.flush();
    } finally {
      store1.close();
    }

    // Reopen fresh ProductStore from same SQLite DB and verify persistence + lossless rollback
    const store2 = new ProductStore({ dataDir, workspaceRoot: wsDir });
    try {
      expect(store2.getSession('sess_temp_del')).toBeUndefined();
      const loaded = store2.getSession('sess_legacy_01');
      expect(loaded?.entries).toHaveLength(10);
      expect(store2.searchSessions('Incremental', 5).some((h) => h.sessionId === 'sess_legacy_01')).toBe(true);

      const fullCp = store2.getCheckpoint('cp_big_01');
      expect(fullCp?.beforeContent.length).toBeGreaterThan(10_000);
      const ws = new NodeWorkspaceOperations(wsDir);
      const rb = await store2.rollbackCheckpoint('cp_big_01', ws);
      expect(rb.ok).toBe(true);
      expect(readFileSync(join(wsDir, 'src/demo.ts'), 'utf8')).toContain('originalLine');
    } finally {
      store2.close();
    }
  });

  it('serves Brotli/Gzip compressed JSON, ETag 304 Not Modified, summary bootstrap, pagination & FTS5 search API', async () => {
    const dataDir = makeTempDir('osmat-http-perf-data-');
    const wsDir = makeTempDir('osmat-http-perf-ws-');
    const srv = createOsmatServer({ port: 0, dataDir, workspaceDir: wsDir, skipAdbProbe: true });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // Seed 5 sessions with entries so payload exceeds 1 KiB compression threshold
    for (let i = 0; i < 5; i += 1) {
      const s = srv.productStore.createSession({
        sessionId: `sess_http_${i}`,
        title: i === 2 ? '微前端渲染优化方案' : `Benchmark Session ${i}`,
      });
      srv.productStore.appendSessionEntriesFast(s.sessionId, [
        {
          id: `e_${i}_1`,
          parentId: null,
          timestamp: new Date().toISOString(),
          kind: 'user',
          harnessMode: 'pi-sovereign',
          content: 'Lorem ipsum '.repeat(40) + (i === 2 ? ' 虚拟滚动优化' : ''),
        },
        {
          id: `e_${i}_2`,
          parentId: `e_${i}_1`,
          timestamp: new Date().toISOString(),
          kind: 'assistant',
          harnessMode: 'pi-sovereign',
          content: 'Detailed architectural response '.repeat(40),
        },
      ]);
    }
    await srv.productStore.flush();

    // 1. Raw HTTP GET with Accept-Encoding: br verifies true wire Brotli compression + ETag
    const wire = await new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>((resolveWire, rejectWire) => {
      httpGet(`${url}/v1/product/bootstrap?includeArchived=1&summary=1&fast=1`, { headers: { 'Accept-Encoding': 'br' } }, (r) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => resolveWire({ status: r.statusCode ?? 0, headers: r.headers, body: Buffer.concat(chunks) }));
      }).on('error', rejectWire);
    });
    expect(wire.status).toBe(200);
    const etag = String(wire.headers.etag ?? '');
    expect(etag).toBeTruthy();
    expect(wire.headers['content-encoding']).toBe('br');
    const decodedStr = brotliDecompressSync(wire.body).toString('utf8');
    expect(wire.body.length).toBeLessThan(Buffer.byteLength(decodedStr, 'utf8'));
    const bootJson = JSON.parse(decodedStr) as { ok: boolean; sessions: Array<{ entries: unknown[]; summaryOnly?: boolean }> };
    expect(bootJson.ok).toBe(true);
    expect(bootJson.sessions).toHaveLength(5);
    expect(bootJson.sessions.every((s) => s.entries.length === 0 && s.summaryOnly === true)).toBe(true);

    // 2. Conditional GET with If-None-Match -> 304 Not Modified
    const res304 = await fetch(`${url}/v1/product/bootstrap?includeArchived=1&summary=1&fast=1`, {
      headers: { 'If-None-Match': etag },
    });
    expect(res304.status).toBe(304);

    // 3. FTS5 search endpoint
    const searchRes = await fetch(`${url}/v1/sessions/search?q=${encodeURIComponent('虚拟滚动')}`);
    expect(searchRes.status).toBe(200);
    const searchJson = (await searchRes.json()) as { ok: boolean; hits: Array<{ sessionId: string }> };
    expect(searchJson.ok).toBe(true);
    expect(searchJson.hits.some((h) => h.sessionId === 'sess_http_2')).toBe(true);

    // 4. Session pagination endpoint
    const pageRes = await fetch(`${url}/v1/sessions/sess_http_2?offset=1&limit=1`);
    expect(pageRes.status).toBe(200);
    const pageJson = (await pageRes.json()) as { totalEntries: number; session: { entries: Array<{ id: string }> } };
    expect(pageJson.totalEntries).toBe(2);
    expect(pageJson.session.entries.map((e) => e.id)).toEqual(['e_2_2']);

    // 5. StaticAssetCache single-flight concurrent load & exact totalBytes accounting
    const assetFile = join(wsDir, 'bundle.js');
    const assetContent = 'export const msg = "' + 'A'.repeat(2048) + '";\n';
    writeFileSync(assetFile, assetContent, 'utf8');
    const assetCache = new StaticAssetCache();
    const [a1, a2, a3] = await Promise.all([
      assetCache.getOrLoad(assetFile, 'text/javascript', 'public, max-age=31536000, immutable', true),
      assetCache.getOrLoad(assetFile, 'text/javascript', 'public, max-age=31536000, immutable', true),
      assetCache.getOrLoad(assetFile, 'text/javascript', 'public, max-age=31536000, immutable', true),
    ]);
    expect(a1).not.toBeNull();
    expect(a1).toBe(a2);
    expect(a2).toBe(a3);
    expect(assetCache.getTotalBytes()).toBe(Buffer.byteLength(assetContent, 'utf8'));
  });

  it('scopes ETag boot nonces per ProductStore instance across restarts and isolates per-session ETags', async () => {
    const dataDir = makeTempDir('osmat-etag-nonce-data-');
    const wsDir = makeTempDir('osmat-etag-nonce-ws-');

    const srv1 = createOsmatServer({ port: 0, dataDir, workspaceDir: wsDir, skipAdbProbe: true });
    activeServers.push(srv1);
    await srv1.start(0, '127.0.0.1');

    // Seed two sessions and restart once so session A starts at revision 1 on boot
    srv1.productStore.createSession({ sessionId: 'sess_etag_a', title: 'Session A v1' });
    srv1.productStore.createSession({ sessionId: 'sess_etag_b', title: 'Session B v1' });
    await srv1.productStore.flush();
    await srv1.shutdown();
    activeServers.pop();

    const srv2 = createOsmatServer({ port: 0, dataDir, workspaceDir: wsDir, skipAdbProbe: true });
    activeServers.push(srv2);
    const { url: url2 } = await srv2.start(0, '127.0.0.1');

    const boot1 = await fetch(`${url2}/v1/product/bootstrap?summary=1&fast=1`);
    expect(boot1.status).toBe(200);
    const bootEtag1 = boot1.headers.get('etag') ?? '';
    expect(bootEtag1).toMatch(/^W\/"b-[0-9a-f]{8}-/);

    const list1 = await fetch(`${url2}/v1/sessions?summary=1`);
    expect(list1.status).toBe(200);
    const listEtag1 = list1.headers.get('etag') ?? '';
    expect(listEtag1).toMatch(/^W\/"s-[0-9a-f]{8}-/);

    const itemA1 = await fetch(`${url2}/v1/sessions/sess_etag_a`);
    expect(itemA1.status).toBe(200);
    const itemAEtag1 = itemA1.headers.get('etag') ?? '';
    expect(itemAEtag1).toMatch(/^W\/"si-[0-9a-f]{8}-1-sess_etag_a"$/);

    // Same-instance conditional GETs return 304 Not Modified
    expect((await fetch(`${url2}/v1/product/bootstrap?summary=1&fast=1`, { headers: { 'If-None-Match': bootEtag1 } })).status).toBe(304);
    expect((await fetch(`${url2}/v1/sessions?summary=1`, { headers: { 'If-None-Match': listEtag1 } })).status).toBe(304);
    expect((await fetch(`${url2}/v1/sessions/sess_etag_a`, { headers: { 'If-None-Match': itemAEtag1 } })).status).toBe(304);

    // Cross-session ETag must never leak session A's cache or 304 into session B
    const itemBWithA = await fetch(`${url2}/v1/sessions/sess_etag_b`, { headers: { 'If-None-Match': itemAEtag1 } });
    expect(itemBWithA.status).toBe(200);
    const itemBJson = (await itemBWithA.json()) as { ok: boolean; session: { sessionId: string; title: string } };
    expect(itemBJson.ok).toBe(true);
    expect(itemBJson.session.sessionId).toBe('sess_etag_b');
    expect(itemBJson.session.title).toBe('Session B v1');

    // Mutate persisted data and restart in-process on the same dataDir
    srv2.productStore.updateSession('sess_etag_a', { title: 'Session A v2' });
    srv2.productStore.createSession({ sessionId: 'sess_etag_c', title: 'Session C v1' });
    await srv2.productStore.flush();
    await srv2.shutdown();
    activeServers.pop();

    const srv3 = createOsmatServer({ port: 0, dataDir, workspaceDir: wsDir, skipAdbProbe: true });
    activeServers.push(srv3);
    const { url: url3 } = await srv3.start(0, '127.0.0.1');

    // Old If-None-Match ETags from before restart must return 200 with fresh data and new boot nonces
    const bootAfter = await fetch(`${url3}/v1/product/bootstrap?summary=1&fast=1`, { headers: { 'If-None-Match': bootEtag1 } });
    expect(bootAfter.status).toBe(200);
    const bootEtag2 = bootAfter.headers.get('etag') ?? '';
    expect(bootEtag2).not.toBe(bootEtag1);
    const bootAfterJson = (await bootAfter.json()) as { sessions: Array<{ sessionId: string }> };
    expect(bootAfterJson.sessions.map((s) => s.sessionId)).toContain('sess_etag_c');

    const listAfter = await fetch(`${url3}/v1/sessions?summary=1`, { headers: { 'If-None-Match': listEtag1 } });
    expect(listAfter.status).toBe(200);
    const listEtag2 = listAfter.headers.get('etag') ?? '';
    expect(listEtag2).not.toBe(listEtag1);
    const listAfterJson = (await listAfter.json()) as { sessions: Array<{ sessionId: string }> };
    expect(listAfterJson.sessions.map((s) => s.sessionId)).toContain('sess_etag_c');

    const itemAAfter = await fetch(`${url3}/v1/sessions/sess_etag_a`, { headers: { 'If-None-Match': itemAEtag1 } });
    expect(itemAAfter.status).toBe(200);
    const itemAEtag2 = itemAAfter.headers.get('etag') ?? '';
    expect(itemAEtag2).not.toBe(itemAEtag1);
    const itemAAfterJson = (await itemAAfter.json()) as { session: { title: string } };
    expect(itemAAfterJson.session.title).toBe('Session A v2');

    // New ETags still hit 304 within the restarted instance
    expect((await fetch(`${url3}/v1/product/bootstrap?summary=1&fast=1`, { headers: { 'If-None-Match': bootEtag2 } })).status).toBe(304);
    expect((await fetch(`${url3}/v1/sessions?summary=1`, { headers: { 'If-None-Match': listEtag2 } })).status).toBe(304);
    expect((await fetch(`${url3}/v1/sessions/sess_etag_a`, { headers: { 'If-None-Match': itemAEtag2 } })).status).toBe(304);
  });

  it('recovers from missing FTS5 (user_version=4) & SQLITE_BUSY, avoids case/separator collisions, and migrates inline checkpoints', async () => {
    const sqliteMod = tryLoadNodeSqlite();
    if (sqliteMod) {
      const ftsDir = makeTempDir('osmat-sqlite-fts-');
      const engine1 = new ProductSqliteEngine(ftsDir, { debounceMs: 50 });
      engine1.setKvJson('seed', { ok: true });
      engine1.close();

      const rawDb = new sqliteMod.DatabaseSync(join(ftsDir, 'osmat-product.db'));
      rawDb.exec('DROP TABLE IF EXISTS session_fts; ALTER TABLE sessions DROP COLUMN effort; PRAGMA user_version = 4;');
      rawDb.close();

      const engine2 = new ProductSqliteEngine(ftsDir, { debounceMs: 10 });
      try {
        engine2.scheduleCreateSession({
          sessionId: 'sess_no_fts',
          title: 'Fallback LIKE Search Session',
          pinned: false,
          archived: false,
          workspaceLabel: 'ws',
          modelId: 'openai/gpt-5.4',
          harnessMode: 'auto',
          executionPlane: 'hybrid-auto',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          entries: [],
          todos: [],
        });
        expect(engine2.searchSessions('Fallback LIKE', 10).some((h) => h.sessionId === 'sess_no_fts')).toBe(true);

        // Transient SQLITE_BUSY on BEGIN IMMEDIATE must restore pendingOps so next flush succeeds
        const internalDb = (engine2 as unknown as { db: { exec: (sql: string) => void } }).db;
        const origExec = internalDb.exec.bind(internalDb);
        let failNextBegin = true;
        internalDb.exec = (sql: string) => {
          if (failNextBegin && sql === 'BEGIN IMMEDIATE') {
            failNextBegin = false;
            throw new Error('SQLITE_BUSY: database is locked');
          }
          return origExec(sql);
        };

        engine2.setKvJson('recovered_key', { saved: 42 });
        expect(() => engine2.flushSync()).toThrow(/SQLITE_BUSY/);
        expect(engine2.getKvJson<{ saved: number }>('recovered_key')).toEqual({ saved: 42 });
      } finally {
        engine2.close();
      }
    }

    // Legacy product-sessions.json & inline product-checkpoints.json migration + case/separator collision safety
    const dataDir = makeTempDir('osmat-p1s4-data-');
    writeFileSync(
      join(dataDir, 'product-sessions.json'),
      JSON.stringify([
        {
          sessionId: 'sess_legacy_delete_me', title: 'Legacy Session', pinned: false, archived: false,
          workspaceLabel: 'ws', modelId: 'anthropic/claude-opus-4-6', harnessMode: 'auto', executionPlane: 'hybrid-auto',
          createdAt: '2026-12-05T00:00:00.000Z', updatedAt: '2026-12-05T00:00:00.000Z', entries: [], todos: [],
        },
      ]),
      'utf8',
    );
    writeFileSync(
      join(dataDir, 'product-checkpoints.json'),
      JSON.stringify([
        {
          checkpointId: 'cp_legacy_inline', sessionId: 'sess_keep', filePath: 'inline.ts', existedBefore: true,
          beforeContent: 'export const ORIGINAL_INLINE = 777;\n', afterContent: 'export const ORIGINAL_INLINE = 888;\n',
          additions: 1, deletions: 1, diffPatch: '', createdAt: '2026-12-05T00:00:00.000Z', rolledBack: false,
        },
      ]),
      'utf8',
    );

    const wsDir = makeTempDir('osmat-p1s4-ws-');
    writeFileSync(join(wsDir, 'inline.ts'), 'export const ORIGINAL_INLINE = 888;\n', 'utf8');
    const ws = new NodeWorkspaceOperations(wsDir, { dataDir });

    const store1 = new ProductStore({ dataDir, workspaceRoot: wsDir });
    try {
      expect(existsSync(join(dataDir, 'product-sessions.json'))).toBe(false);
      expect(store1.deleteSession('sess_legacy_delete_me')).toBe(true);

      store1.createSession({ sessionId: 'sess_CaseCollide', title: 'Upper', effort: 'low' });
      store1.updateSession('sess_CaseCollide', { effort: 'high', harnessMode: 'auto' });
      expect(store1.getSession('sess_CaseCollide')?.effort).toBe('high');
      store1.createSession({ sessionId: 'sess_casecollide', title: 'Lower' });
      store1.createSession({ sessionId: 'ns/alpha', title: 'Slash' });
      store1.createSession({ sessionId: 'ns:alpha', title: 'Colon' });

      expect((await store1.rollbackCheckpoint('cp_legacy_inline', ws)).ok).toBe(true);
      await store1.flush();
    } finally {
      store1.close();
    }

    const store2 = new ProductStore({ dataDir, workspaceRoot: wsDir });
    try {
      expect(store2.getSession('sess_legacy_delete_me')).toBeUndefined();
      expect(store2.getSession('sess_CaseCollide')?.title).toBe('Upper');
      expect(store2.getSession('sess_CaseCollide')?.effort).toBe('high');
      expect(store2.getSession('sess_casecollide')?.effort).toBe('');
      expect(store2.getSession('sess_casecollide')?.title).toBe('Lower');
      expect(store2.getSession('ns/alpha')?.title).toBe('Slash');
      expect(store2.getSession('ns:alpha')?.title).toBe('Colon');
      expect(store2.getCheckpoint('cp_legacy_inline')?.beforeContent).toBe('export const ORIGINAL_INLINE = 777;\n');
    } finally {
      store2.close();
    }
  });

  it('captures full >50 KiB / >2000-line checkpoints without truncation and skips >8 MiB truncated checkpoints', async () => {
    const wsRoot = makeTempDir('osmat-large-cp-ws-');
    const ws = new NodeWorkspaceOperations(wsRoot);
    const largeLines = Array.from({ length: 2_800 }, (_, i) => `export const ITEM_${i} = "${'x'.repeat(28)}_${i}";`);
    const originalLarge = `${largeLines.join('\n')}\n`;
    expect(Buffer.byteLength(originalLarge, 'utf8')).toBeGreaterThan(100 * 1024);
    writeFileSync(join(wsRoot, 'large.ts'), originalLarge, 'utf8');

    const model = getBuiltinModelCatalog()[0]!;
    const decision = routeTaskAndModel(model, analyzeTaskPrompt('Update large.ts'), DEFAULT_DIY_PROFILE, 'omo-guarded');
    let turn = 0;
    const loopRes = await runAdaptiveAgentLoop({
      prompt: 'Edit line 1 of large.ts',
      sessionId: 'sess_large_cp',
      model,
      decision,
      diy: DEFAULT_DIY_PROFILE,
      workspace: ws,
      streamTurn: async (req: WireTurnRequest): Promise<WireTurnResult> => {
        turn += 1;
        const usage = { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 };
        if (turn === 1) {
          return {
            ok: true, protocolUsed: 'anthropic-messages', stopReason: 'tool_use', text: '', thinking: '',
            toolCalls: [{ id: 'c1', name: 'read_file', inputJson: '{}', input: { path: 'large.ts', offsetLine: 1, limitLines: 20 } }],
            resolvedModel: req.model.id, resolvedProvider: 'anthropic', ttftMs: 1, usage,
          };
        }
        if (turn === 2) {
          return {
            ok: true, protocolUsed: 'anthropic-messages', stopReason: 'tool_use', text: '', thinking: '',
            toolCalls: [{ id: 'c2', name: 'edit_file', inputJson: '{}', input: { path: 'large.ts', oldText: largeLines[0]!, newText: 'export const ITEM_0 = "CHANGED";' } }],
            resolvedModel: req.model.id, resolvedProvider: 'anthropic', ttftMs: 1, usage,
          };
        }
        return {
          ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn', text: 'Done.', thinking: '',
          toolCalls: [], resolvedModel: req.model.id, resolvedProvider: 'anthropic', ttftMs: 1, usage,
        };
      },
    });

    expect(loopRes.ok).toBe(true);
    expect(loopRes.checkpoints).toHaveLength(1);
    expect(loopRes.checkpoints![0]!.beforeContent.length).toBe(originalLarge.length);

    const store = new ProductStore({ workspaceRoot: wsRoot });
    const cp = store.addCheckpoint(loopRes.checkpoints![0]!);
    expect((await store.rollbackCheckpoint(cp.checkpointId, ws)).ok).toBe(true);
    expect(readFileSync(join(wsRoot, 'large.ts'), 'utf8')).toBe(originalLarge);

    const mockOversizedWs = {
      ...ws,
      rootDir: ws.rootDir,
      listFiles: ws.listFiles.bind(ws),
      writeFile: ws.writeFile.bind(ws),
      editFile: ws.editFile.bind(ws),
      execShell: ws.execShell.bind(ws),
      readFile: async (p: Parameters<typeof ws.readFile>[0]) =>
        p.forCheckpoint
          ? { ok: true, path: p.path, content: '', totalLines: 0, returnedLines: 0, startLine: 1, endLine: 0, truncated: true, lineEnding: 'LF' as const, readToken: '' }
          : ws.readFile(p),
    };
    let overTurn = 0;
    const overRes = await runAdaptiveAgentLoop({
      prompt: 'Overwrite huge.txt',
      sessionId: 'sess_over_cp',
      model,
      decision: routeTaskAndModel(model, analyzeTaskPrompt('Write huge.txt'), DEFAULT_DIY_PROFILE, 'pi-sovereign'),
      diy: DEFAULT_DIY_PROFILE,
      workspace: mockOversizedWs,
      streamTurn: async (req) => {
        overTurn += 1;
        const usage = { inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 };
        if (overTurn === 1) {
          return {
            ok: true, protocolUsed: 'anthropic-messages', stopReason: 'tool_use', text: '', thinking: '',
            toolCalls: [{ id: 'w1', name: 'write_file', inputJson: '{}', input: { path: 'huge.txt', content: 'small replacement\n' } }],
            resolvedModel: req.model.id, resolvedProvider: 'anthropic', ttftMs: 1, usage,
          };
        }
        return { ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn', text: 'Ok', thinking: '', toolCalls: [], resolvedModel: req.model.id, resolvedProvider: 'anthropic', ttftMs: 1, usage };
      },
    });
    expect(overRes.checkpoints).toHaveLength(0);
  });
});

/**
 * Regression suite for paginated `GET /v1/sessions/:id` bounds clamping,
 * `JsonResponseCache` ETag/304 + Gzip compression, mutation invalidation, and `DELETE` eviction.
 * Author: Tanner
 */
import { get as httpGet } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';
import { JsonResponseCache } from '../src/http-perf.js';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';

interface PaginatedSessionPayload {
  ok: boolean;
  session: PersistentChatSession & { entryCount: number };
  totalEntries: number;
  offset: number;
  limit: number;
  hasMore?: boolean;
  siblingBranches?: Record<string, {
    index: number;
    total: number;
    prevLeafId: string | null;
    nextLeafId: string | null;
    siblings: Array<{ entryId: string; leafId: string }>;
  }>;
}

function rawGet(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return new Promise((resolveWire, rejectWire) => {
    httpGet(url, { headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolveWire({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', rejectWire);
  });
}

function makeEntries(prefix: string, count: number, repeat = 1): SessionTreeEntry[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `${prefix}-e${idx + 1}`,
    parentId: idx === 0 ? null : `${prefix}-e${idx}`,
    timestamp: `2026-12-26T00:00:0${idx}.000Z`,
    kind: idx % 2 === 0 ? 'user' : 'assistant',
    harnessMode: 'pi-sovereign',
    content: `${prefix} message ${idx + 1} `.repeat(repeat),
  }));
}

describe('GET /v1/sessions/:id paginated bounds, ETag/304, gzip & DELETE eviction', () => {
  const activeServers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (activeServers.length > 0) await activeServers.pop()!.shutdown();
    while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  async function bootServer() {
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-page-data-'));
    const workspaceDir = await mkdtemp(join(tmpdir(), 'osmat-page-ws-'));
    tempDirs.push(dataDir, workspaceDir);
    const srv = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true, autoStartRunner: false });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');
    return { srv, url };
  }

  it('saves model and effort with a small response without bypassing leaf validation', async () => {
    const { srv, url } = await bootServer();
    const session = srv.productStore.createSession({ sessionId: 's_model', title: 'Picker' });
    srv.productStore.appendSessionEntriesFast(session.sessionId, makeEntries('model', 120));
    const endpoint = `${url}/v1/sessions/${session.sessionId}`;
    const patch = (body: object, summary = true) => fetch(`${endpoint}${summary ? '?summary=1' : ''}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const saved = await patch({ modelId: 'adjustable', effort: 'high' });
    expect(await saved.json()).toMatchObject({
      session: { modelId: 'adjustable', effort: 'high', summaryOnly: true, entries: [], entryCount: 120 },
    });
    const invalid = await patch({ activeLeafId: 'does-not-exist' });
    expect(invalid.status).toBe(400);
    const full = await patch({ effort: '' }, false);
    const data = await full.json();
    expect(data.session.entries).toHaveLength(120);
    expect(data.session).toMatchObject({ modelId: 'adjustable', effort: '' });
  });

  it('clamps negative, zero, huge, and non-finite bounds and echoes clamped values', async () => {
    const { srv, url } = await bootServer();
    const s = srv.productStore.createSession({ sessionId: 's_bounds', title: 'Bounds Test' });
    srv.productStore.appendSessionEntriesFast(s.sessionId, makeEntries('b', 4));

    const negRes = await fetch(`${url}/v1/sessions/${s.sessionId}?limit=-5&offset=-10`);
    expect(negRes.status).toBe(200);
    const negBody = (await negRes.json()) as PaginatedSessionPayload;
    expect(negBody.offset).toBe(0);
    expect(negBody.limit).toBe(1);
    expect(negBody.totalEntries).toBe(4);
    expect(negBody.session.entries.map((e) => e.id)).toEqual(['b-e1']);

    // limit=0 must clamp to 1 rather than falling back to 100 via falsy `|| 100`.
    const zeroRes = await fetch(`${url}/v1/sessions/${s.sessionId}?limit=0&offset=1`);
    expect(zeroRes.status).toBe(200);
    const zeroBody = (await zeroRes.json()) as PaginatedSessionPayload;
    expect(zeroBody.offset).toBe(1);
    expect(zeroBody.limit).toBe(1);
    expect(zeroBody.session.entries.map((e) => e.id)).toEqual(['b-e2']);

    // Huge limit clamps to 500.
    const hugeRes = await fetch(`${url}/v1/sessions/${s.sessionId}?limit=999999&offset=0`);
    expect(hugeRes.status).toBe(200);
    const hugeBody = (await hugeRes.json()) as PaginatedSessionPayload;
    expect(hugeBody.offset).toBe(0);
    expect(hugeBody.limit).toBe(500);
    expect(hugeBody.session.entries).toHaveLength(4);

    // Non-finite limit/offset fall back to defaults (100 / 0).
    const nanRes = await fetch(`${url}/v1/sessions/${s.sessionId}?limit=abc&offset=xyz`);
    expect(nanRes.status).toBe(200);
    const nanBody = (await nanRes.json()) as PaginatedSessionPayload;
    expect(nanBody.offset).toBe(0);
    expect(nanBody.limit).toBe(100);
    expect(nanBody.session.entries).toHaveLength(4);

    // Missing session still returns 404.
    const missingRes = await fetch(`${url}/v1/sessions/does_not_exist?limit=10&offset=0`);
    expect(missingRes.status).toBe(404);
  });

  it('serves weak ETag, 304 Not Modified, gzip compression with Vary: Accept-Encoding, and invalidates on mutation', async () => {
    const { srv, url } = await bootServer();
    const s = srv.productStore.createSession({ sessionId: 's_cache', title: 'Cache Test' });
    srv.productStore.appendSessionEntriesFast(s.sessionId, makeEntries('c', 4, 80));

    // Gzip wire response with ETag and Vary: Accept-Encoding.
    const wire = await rawGet(`${url}/v1/sessions/${s.sessionId}?limit=2&offset=0`, { 'Accept-Encoding': 'gzip' });
    expect(wire.status).toBe(200);
    const etag1 = String(wire.headers.etag ?? '');
    expect(etag1).toMatch(/^W\/"/);
    expect(wire.headers['content-encoding']).toBe('gzip');
    expect(String(wire.headers.vary ?? '').toLowerCase()).toContain('accept-encoding');

    const decoded = JSON.parse(gunzipSync(wire.body).toString('utf8')) as PaginatedSessionPayload;
    expect(decoded.ok).toBe(true);
    expect(decoded.offset).toBe(0);
    expect(decoded.limit).toBe(2);
    expect(decoded.totalEntries).toBe(4);
    expect(decoded.session.entries.map((e) => e.id)).toEqual(['c-e1', 'c-e2']);

    // Conditional request with matching ETag returns 304 Not Modified.
    const res304 = await rawGet(`${url}/v1/sessions/${s.sessionId}?limit=2&offset=0`, { 'If-None-Match': etag1 });
    expect(res304.status).toBe(304);
    expect(res304.headers.etag).toBe(etag1);
    expect(res304.body.length).toBe(0);

    // Different pagination window and active branch mode produce distinct ETags.
    const page2Res = await fetch(`${url}/v1/sessions/${s.sessionId}?limit=2&offset=2`);
    expect(page2Res.status).toBe(200);
    expect(page2Res.headers.get('etag')).not.toBe(etag1);

    const activeRes = await fetch(`${url}/v1/sessions/${s.sessionId}?branch=active&limit=2&offset=0`);
    expect(activeRes.status).toBe(200);
    expect(activeRes.headers.get('etag')).not.toBe(etag1);

    // Mutating the session invalidates the paginated ETag (no stale 304).
    const patchRes = await fetch(`${url}/v1/sessions/${s.sessionId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Cache Test Updated' }),
    });
    expect(patchRes.status).toBe(200);

    const afterMutRes = await rawGet(`${url}/v1/sessions/${s.sessionId}?limit=2&offset=0`, { 'If-None-Match': etag1 });
    expect(afterMutRes.status).toBe(200);
    expect(afterMutRes.headers.etag).toBeTruthy();
    expect(afterMutRes.headers.etag).not.toBe(etag1);
    const afterMutBody = JSON.parse(afterMutRes.body.toString('utf8')) as PaginatedSessionPayload;
    expect(afterMutBody.session.title).toBe('Cache Test Updated');
  });

  it('evicts all cached pages on DELETE without evicting prefix-colliding sibling sessions', async () => {
    const { srv, url } = await bootServer();
    srv.productStore.createSession({ sessionId: 's1', title: 'Session One' });
    srv.productStore.appendSessionEntriesFast('s1', makeEntries('s1', 3));
    srv.productStore.createSession({ sessionId: 's10', title: 'Session Ten' });
    srv.productStore.appendSessionEntriesFast('s10', makeEntries('s10', 3));

    const getPageSpy = vi.spyOn(srv.productStore, 'getSessionPage');

    // Warm paginated caches for s1 and s10.
    expect((await fetch(`${url}/v1/sessions/s1?limit=2&offset=0`)).status).toBe(200);
    expect((await fetch(`${url}/v1/sessions/s1?branch=active&limit=2&offset=0`)).status).toBe(200);
    expect((await fetch(`${url}/v1/sessions/s10?limit=2&offset=0`)).status).toBe(200);
    expect(getPageSpy).toHaveBeenCalledTimes(3);

    // Repeat fetch hits JsonResponseCache without calling getSessionPage again.
    expect((await fetch(`${url}/v1/sessions/s1?limit=2&offset=0`)).status).toBe(200);
    expect((await fetch(`${url}/v1/sessions/s10?limit=2&offset=0`)).status).toBe(200);
    expect(getPageSpy).toHaveBeenCalledTimes(3);

    // Delete s1; s1 becomes 404 while s10 remains cached (no extra getSessionPage call).
    const delRes = await fetch(`${url}/v1/sessions/s1`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);
    expect((await fetch(`${url}/v1/sessions/s1?limit=2&offset=0`)).status).toBe(404);
    expect((await fetch(`${url}/v1/sessions/s10?limit=2&offset=0`)).status).toBe(200);
    expect(getPageSpy).toHaveBeenCalledTimes(3);

    // Recreating s1 with the same ID must rebuild instead of serving evicted cache entries.
    srv.productStore.createSession({ sessionId: 's1', title: 'Session One Recreated' });
    const recreated = await fetch(`${url}/v1/sessions/s1?limit=2&offset=0`);
    expect(recreated.status).toBe(200);
    expect(((await recreated.json()) as PaginatedSessionPayload).session.title).toBe('Session One Recreated');
    expect(getPageSpy).toHaveBeenCalledTimes(4);
  });

  it('serves oversized histories without caching them or evicting small pages', () => {
    const cache = new JsonResponseCache(16, 128);
    const req = { headers: {} } as IncomingMessage;
    const end = vi.fn();
    const res = { getHeader: () => undefined, writeHead: () => res, end } as unknown as ServerResponse;
    const small = vi.fn(() => ({ id: 'page' }));
    const large = vi.fn(() => ({ content: '文'.repeat(100) }));
    for (let pass = 0; pass < 2; pass += 1) {
      cache.send(req, res, 'page', 'v1', small);
      cache.send(req, res, 'full', 'v1', large);
    }
    expect(small).toHaveBeenCalledTimes(1);
    expect(large).toHaveBeenCalledTimes(2);
    expect(JSON.parse(end.mock.lastCall![0].toString())).toEqual({ content: '文'.repeat(100) });
  });

  it('serves gzip even when only the raw response fits in the cache', () => {
    const payload = { content: 'x'.repeat(3000) };
    const budget = Buffer.byteLength(JSON.stringify(payload));
    const cache = new JsonResponseCache(4, budget);
    const req = { headers: { 'accept-encoding': 'gzip' } } as IncomingMessage;
    const end = vi.fn();
    const res = { getHeader: () => undefined, writeHead: () => res, end } as unknown as ServerResponse;
    const build = vi.fn(() => payload);
    cache.send(req, res, 'full', 'v1', build);
    cache.send(req, res, 'full', 'v1', build);
    expect(build).toHaveBeenCalledTimes(1);
    expect(JSON.parse(gunzipSync(end.mock.lastCall![0]).toString())).toEqual(payload);
    expect((cache as unknown as { totalBytes: number }).totalBytes).toBe(budget);
  });

  it('JsonResponseCache.deletePrefix removes only matching keys', () => {
    const cache = new JsonResponseCache(16);
    const sendOnce = (key: string, etag: string, build: () => unknown) => {
      const req = { headers: {} } as IncomingMessage;
      const res = {
        getHeader: () => undefined,
        writeHead: () => res,
        end: () => res,
      } as unknown as ServerResponse;
      cache.send(req, res, key, etag, build);
    };

    const buildS1Full = vi.fn(() => ({ id: 's1' }));
    const buildS1Page = vi.fn(() => ({ id: 's1', page: 1 }));
    const buildS10Page = vi.fn(() => ({ id: 's10', page: 1 }));

    sendOnce('sess:s1', 'W/"1"', buildS1Full);
    sendOnce('sess:s1:all:p:0:10', 'W/"2"', buildS1Page);
    sendOnce('sess:s10:all:p:0:10', 'W/"3"', buildS10Page);

    cache.delete('sess:s1');
    cache.deletePrefix('sess:s1:');

    sendOnce('sess:s1', 'W/"1"', buildS1Full);
    sendOnce('sess:s1:all:p:0:10', 'W/"2"', buildS1Page);
    sendOnce('sess:s10:all:p:0:10', 'W/"3"', buildS10Page);

    expect(buildS1Full).toHaveBeenCalledTimes(2);
    expect(buildS1Page).toHaveBeenCalledTimes(2);
    expect(buildS10Page).toHaveBeenCalledTimes(1);
  });

  it('supports tail-first pagination, cuts 1,200-entry payload bytes, and returns siblingBranches for active branch', async () => {
    const { srv, url } = await bootServer();
    const s = srv.productStore.createSession({ sessionId: 'sess-huge', title: 'Huge Session' });
    const hugeEntries: SessionTreeEntry[] = Array.from({ length: 1200 }, (_, idx) => ({
      id: `h-e${idx + 1}`,
      parentId: idx === 0 ? null : `h-e${idx}`,
      timestamp: new Date(Date.UTC(2026, 11, 27, 0, 0, idx)).toISOString(),
      kind: idx % 2 === 0 ? 'user' : 'assistant',
      harnessMode: 'pi-sovereign',
      content: `entry ${idx + 1}: ${'sample-content '.repeat(12)}`,
    }));
    srv.productStore.appendSessionEntriesFast(s.sessionId, hugeEntries);

    const fullWire = await rawGet(`${url}/v1/sessions/${s.sessionId}`);
    expect(fullWire.status).toBe(200);

    const tailWire = await rawGet(`${url}/v1/sessions/${s.sessionId}?branch=active&tail=1&limit=100`);
    expect(tailWire.status).toBe(200);
    const tailBody = JSON.parse(tailWire.body.toString('utf8')) as PaginatedSessionPayload;
    expect(tailBody.ok).toBe(true);
    expect(tailBody.totalEntries).toBe(1200);
    expect(tailBody.offset).toBe(1100);
    expect(tailBody.limit).toBe(100);
    expect(tailBody.hasMore).toBe(true);
    expect(tailBody.session.entries).toHaveLength(100);
    expect(tailBody.session.entryCount).toBe(1200);
    expect(tailBody.session.entries[0]!.id).toBe('h-e1101');
    expect(tailBody.session.entries.at(-1)!.id).toBe('h-e1200');
    expect(tailWire.body.length).toBeLessThan(fullWire.body.length * 0.15);

    // Tail pagination with offset skips from the end and resolves 0-based start offset.
    const olderTailRes = await fetch(`${url}/v1/sessions/${s.sessionId}?branch=active&tail=1&offset=100&limit=100`);
    expect(olderTailRes.status).toBe(200);
    const olderTailBody = (await olderTailRes.json()) as PaginatedSessionPayload;
    expect(olderTailBody.offset).toBe(1000);
    expect(olderTailBody.hasMore).toBe(true);
    expect(olderTailBody.session.entries[0]!.id).toBe('h-e1001');
    expect(olderTailBody.session.entries.at(-1)!.id).toBe('h-e1100');

    // Past-the-start tail offset returns empty slice with offset=0 and hasMore=false.
    const exhaustedRes = await fetch(`${url}/v1/sessions/${s.sessionId}?branch=active&tail=1&offset=1200&limit=100`);
    expect(exhaustedRes.status).toBe(200);
    const exhaustedBody = (await exhaustedRes.json()) as PaginatedSessionPayload;
    expect(exhaustedBody.offset).toBe(0);
    expect(exhaustedBody.hasMore).toBe(false);
    expect(exhaustedBody.session.entries).toEqual([]);

    // Active-branch tail page returns lightweight sibling-fork descriptors without inactive entries.
    const forked = srv.productStore.createSession({ sessionId: 'sess-fork', title: 'Forked' });
    srv.productStore.appendSessionEntriesFast(forked.sessionId, [
      { id: 'u1', parentId: null, timestamp: '2026-12-27T00:00:00.000Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'q1' },
      { id: 'a1_a', parentId: 'u1', timestamp: '2026-12-27T00:00:01.000Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'ans A' },
      { id: 'u2_a', parentId: 'a1_a', timestamp: '2026-12-27T00:00:02.000Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'q2 A' },
      { id: 'a2_a', parentId: 'u2_a', timestamp: '2026-12-27T00:00:03.000Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'ans2 A' },
      { id: 'a1_b', parentId: 'u1', timestamp: '2026-12-27T00:00:04.000Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'ans B' },
      { id: 'u2_b', parentId: 'a1_b', timestamp: '2026-12-27T00:00:05.000Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'q2 B' },
      { id: 'a2_b', parentId: 'u2_b', timestamp: '2026-12-27T00:00:06.000Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'ans2 B' },
    ]);
    const forkRes = await fetch(`${url}/v1/sessions/${forked.sessionId}?branch=active&tail=1&limit=4`);
    expect(forkRes.status).toBe(200);
    const forkBody = (await forkRes.json()) as PaginatedSessionPayload;
    expect(forkBody.totalEntries).toBe(4);
    expect(forkBody.session.entryCount).toBe(7);
    expect(forkBody.session.entries.map((e) => e.id)).toEqual(['u1', 'a1_b', 'u2_b', 'a2_b']);
    expect(forkBody.siblingBranches?.a1_b).toEqual({
      index: 1,
      total: 2,
      prevLeafId: 'a2_a',
      nextLeafId: null,
      siblings: [
        { entryId: 'a1_a', leafId: 'a2_a' },
        { entryId: 'a1_b', leafId: 'a2_b' },
      ],
    });
  });

  it('isolates weak ETags across full, head, tail, and branch=active variants and evicts all pages on turn restore', async () => {
    const { srv, url } = await bootServer();
    const s = srv.productStore.createSession({ sessionId: 's_variants', title: 'Variants Test' });
    srv.productStore.appendSessionEntriesFast(s.sessionId, makeEntries('v', 6));

    const queries = [
      '',
      '?branch=active',
      '?limit=2&offset=0',
      '?branch=active&limit=2&offset=0',
      '?tail=1&limit=2&offset=0',
      '?branch=active&tail=1&limit=2&offset=0',
    ];
    const etags: string[] = [];
    for (const q of queries) {
      const res = await rawGet(`${url}/v1/sessions/${s.sessionId}${q}`);
      expect(res.status).toBe(200);
      const etag = String(res.headers.etag ?? '');
      expect(etag).toMatch(/^W\/"/);
      etags.push(etag);
    }
    // Every variant must have a distinct ETag.
    expect(new Set(etags).size).toBe(queries.length);

    // Matching ETag returns 304, cross-variant ETag returns 200.
    const tailActiveIdx = 5;
    const headActiveIdx = 3;
    const hit304 = await rawGet(`${url}/v1/sessions/${s.sessionId}${queries[tailActiveIdx]}`, {
      'If-None-Match': etags[tailActiveIdx]!,
    });
    expect(hit304.status).toBe(304);
    const crossMiss = await rawGet(`${url}/v1/sessions/${s.sessionId}${queries[tailActiveIdx]}`, {
      'If-None-Match': etags[headActiveIdx]!,
    });
    expect(crossMiss.status).toBe(200);

    // Turn restore must invalidate all cached paginated/tail keys and bump ETags.
    const getPageSpy = vi.spyOn(srv.productStore, 'getSessionPage');
    const restoreRes = await fetch(`${url}/v1/sessions/${s.sessionId}/turns/v-e4/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'conversation' }),
    });
    expect(restoreRes.status).toBe(200);

    const afterRestore = await rawGet(`${url}/v1/sessions/${s.sessionId}${queries[tailActiveIdx]}`, {
      'If-None-Match': etags[tailActiveIdx]!,
    });
    expect(afterRestore.status).toBe(200);
    expect(afterRestore.headers.etag).not.toBe(etags[tailActiveIdx]);
    expect(getPageSpy).toHaveBeenCalledTimes(1);
    const restoredBody = JSON.parse(afterRestore.body.toString('utf8')) as PaginatedSessionPayload;
    expect(restoredBody.totalEntries).toBe(4);
    expect(restoredBody.session.entries.map((e) => e.id)).toEqual(['v-e3', 'v-e4']);
  });

  it('normalizes legacy flat prefixes when computing siblingBranches for active-branch pages', async () => {
    const { srv, url } = await bootServer();

    // Legacy flat root fork: branch 1 leaf resolves to a1 (deepest flat descendant), not u1
    const rootFork = srv.productStore.createSession({ sessionId: 'sess-legacy-root-fork', title: 'Legacy Root Fork' });
    srv.productStore.appendSessionEntriesFast(rootFork.sessionId, [
      { id: 'u1', parentId: null, timestamp: '2026-12-27T00:00:00.000Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Turn 1 orig' },
      { id: 'a1', parentId: null, timestamp: '2026-12-27T00:00:01.000Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Reply 1 orig' },
      { id: 'u1_new', parentId: null, timestamp: '2026-12-27T00:00:02.000Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Turn 1 edit' },
      { id: 'a1_new', parentId: 'u1_new', timestamp: '2026-12-27T00:00:03.000Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Reply 1 edit' },
    ]);

    const rootRes = await fetch(`${url}/v1/sessions/${rootFork.sessionId}?branch=active&tail=1&limit=10`);
    expect(rootRes.status).toBe(200);
    const rootBody = (await rootRes.json()) as PaginatedSessionPayload;
    expect(rootBody.session.entries.map((e) => e.id)).toEqual(['u1_new', 'a1_new']);
    expect(rootBody.siblingBranches).toEqual({
      u1_new: {
        index: 1,
        total: 2,
        prevLeafId: 'a1',
        nextLeafId: null,
        siblings: [
          { entryId: 'u1', leafId: 'a1' },
          { entryId: 'u1_new', leafId: 'a1_new' },
        ],
      },
    });

    // Legacy flat mid-session fork: pairs u2/u2b under a1 without falsely pairing u1 with u2
    const midFork = srv.productStore.createSession({ sessionId: 'sess-legacy-mid-fork', title: 'Legacy Mid Fork' });
    srv.productStore.appendSessionEntriesFast(midFork.sessionId, [
      { id: 'u1', parentId: null, timestamp: '2026-12-27T00:00:00.000Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Turn 1' },
      { id: 'a1', parentId: null, timestamp: '2026-12-27T00:00:01.000Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Reply 1' },
      { id: 'u2', parentId: null, timestamp: '2026-12-27T00:00:02.000Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Turn 2 orig' },
      { id: 'a2', parentId: null, timestamp: '2026-12-27T00:00:03.000Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Reply 2 orig' },
      { id: 'u2b', parentId: 'a1', timestamp: '2026-12-27T00:00:04.000Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Turn 2 edit' },
      { id: 'a2b', parentId: 'u2b', timestamp: '2026-12-27T00:00:05.000Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Reply 2 edit' },
    ]);

    const midRes = await fetch(`${url}/v1/sessions/${midFork.sessionId}?branch=active&tail=1&limit=10`);
    expect(midRes.status).toBe(200);
    const midBody = (await midRes.json()) as PaginatedSessionPayload;
    expect(midBody.session.entries.map((e) => e.id)).toEqual(['u1', 'a1', 'u2b', 'a2b']);
    expect(midBody.siblingBranches?.u1).toBeUndefined();
    expect(midBody.siblingBranches).toEqual({
      u2b: {
        index: 1,
        total: 2,
        prevLeafId: 'a2',
        nextLeafId: null,
        siblings: [
          { entryId: 'u2', leafId: 'a2' },
          { entryId: 'u2b', leafId: 'a2b' },
        ],
      },
    });
  });

  it('returns siblingBranches on GET ?branch=active for tool-using compare/regenerated turns and none for linear tool loops', async () => {
    const { srv, url } = await bootServer();

    // Case A: Compare run where Model A calls read_file and Model B answers directly
    const compareSess = srv.productStore.createSession({ sessionId: 'sess-compare-tools', title: 'Compare Tools' });
    srv.productStore.appendSessionEntriesFast(compareSess.sessionId, [
      { id: 'u1', parentId: null, timestamp: '2026-12-27T00:00:00.000Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Inspect README' },
      { id: 'tc1', parentId: 'u1', timestamp: '2026-12-27T00:00:01.000Z', kind: 'tool_call', harnessMode: 'pi-sovereign', toolName: 'read_file', content: '{"path":"README.md"}' },
      { id: 'tr1', parentId: 'tc1', timestamp: '2026-12-27T00:00:02.000Z', kind: 'tool_result', harnessMode: 'pi-sovereign', toolName: 'read_file', toolStatus: 'completed', content: 'readme body' },
      { id: 'a1', parentId: 'tr1', timestamp: '2026-12-27T00:00:03.000Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Model A reply' },
      { id: 'a2', parentId: 'u1', timestamp: '2026-12-27T00:00:04.000Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Model B direct reply' },
    ]);
    srv.productStore.updateSession(compareSess.sessionId, { activeLeafId: 'a1' });

    const compareRes = await fetch(`${url}/v1/sessions/${compareSess.sessionId}?branch=active`);
    expect(compareRes.status).toBe(200);
    const compareBody = (await compareRes.json()) as PaginatedSessionPayload;
    expect(compareBody.session.entries.map((e) => e.id)).toEqual(['u1', 'tc1', 'tr1', 'a1']);
    expect(compareBody.siblingBranches).toEqual({
      a1: {
        index: 0,
        total: 2,
        prevLeafId: null,
        nextLeafId: 'a2',
        siblings: [
          { entryId: 'a1', leafId: 'a1' },
          { entryId: 'a2', leafId: 'a2' },
        ],
      },
    });

    // Case B: Regenerated turn where both Attempt 1 and Attempt 2 invoke tools
    const regenSess = srv.productStore.createSession({ sessionId: 'sess-regen-tools', title: 'Regen Tools' });
    srv.productStore.appendSessionEntriesFast(regenSess.sessionId, [
      { id: 'u1', parentId: null, timestamp: '2026-12-27T00:00:00.000Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Check files' },
      { id: 'tc1', parentId: 'u1', timestamp: '2026-12-27T00:00:01.000Z', kind: 'tool_call', harnessMode: 'pi-sovereign', toolName: 'read_file', content: '{"path":"a.ts"}' },
      { id: 'tr1', parentId: 'tc1', timestamp: '2026-12-27T00:00:02.000Z', kind: 'tool_result', harnessMode: 'pi-sovereign', toolName: 'read_file', toolStatus: 'completed', content: 'a' },
      { id: 'a1', parentId: 'tr1', timestamp: '2026-12-27T00:00:03.000Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Attempt 1' },
      { id: 'tc2', parentId: 'u1', timestamp: '2026-12-27T00:00:04.000Z', kind: 'tool_call', harnessMode: 'pi-sovereign', toolName: 'read_file', content: '{"path":"b.ts"}' },
      { id: 'tr2', parentId: 'tc2', timestamp: '2026-12-27T00:00:05.000Z', kind: 'tool_result', harnessMode: 'pi-sovereign', toolName: 'read_file', toolStatus: 'completed', content: 'b' },
      { id: 'a2', parentId: 'tr2', timestamp: '2026-12-27T00:00:06.000Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Attempt 2' },
    ]);

    const regenRes = await fetch(`${url}/v1/sessions/${regenSess.sessionId}?branch=active&tail=1&limit=10`);
    expect(regenRes.status).toBe(200);
    const regenBody = (await regenRes.json()) as PaginatedSessionPayload;
    expect(regenBody.session.entries.map((e) => e.id)).toEqual(['u1', 'tc2', 'tr2', 'a2']);
    expect(regenBody.siblingBranches).toEqual({
      a2: {
        index: 1,
        total: 2,
        prevLeafId: 'a1',
        nextLeafId: null,
        siblings: [
          { entryId: 'a1', leafId: 'a1' },
          { entryId: 'a2', leafId: 'a2' },
        ],
      },
    });

    // Linear multi-step tool loop produces empty siblingBranches
    const linearSess = srv.productStore.createSession({ sessionId: 'sess-linear-tool-loop', title: 'Linear Loop' });
    srv.productStore.appendSessionEntriesFast(linearSess.sessionId, [
      { id: 'u1', parentId: null, timestamp: '2026-12-27T00:00:00.000Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Run check' },
      { id: 'a1', parentId: 'u1', timestamp: '2026-12-27T00:00:01.000Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Checking...' },
      { id: 'tc1', parentId: 'a1', timestamp: '2026-12-27T00:00:02.000Z', kind: 'tool_call', harnessMode: 'pi-sovereign', toolName: 'read_file', content: '{"path":"a.ts"}' },
      { id: 'tr1', parentId: 'tc1', timestamp: '2026-12-27T00:00:03.000Z', kind: 'tool_result', harnessMode: 'pi-sovereign', toolName: 'read_file', toolStatus: 'completed', content: 'ok' },
      { id: 'a2', parentId: 'tr1', timestamp: '2026-12-27T00:00:04.000Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Done.' },
    ]);

    const linearRes = await fetch(`${url}/v1/sessions/${linearSess.sessionId}?branch=active`);
    expect(linearRes.status).toBe(200);
    const linearBody = (await linearRes.json()) as PaginatedSessionPayload;
    expect(linearBody.siblingBranches).toEqual({});
  });
});

/**
 * Regressions for server active-branch reads (`ProductStore.getSessionPage` and
 * `GET /v1/sessions/:id?branch=active`) using `projectActiveBranchEntries`.
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { InvalidActiveLeafIdError } from '../src/product-store-helpers.js';

interface SessionResponse {
  ok: boolean;
  session: PersistentChatSession;
  totalEntries?: number;
  offset?: number;
  limit?: number;
}

interface ExportResponse {
  ok: boolean;
  sessionId: string;
  markdown: string;
  filename: string;
}

const NOW = '2026-12-25T00:00:00.000Z';

function makeEntry(
  id: string,
  parentId: string | null,
  kind: SessionTreeEntry['kind'],
  content: string,
): SessionTreeEntry {
  return { id, parentId, timestamp: NOW, kind, harnessMode: 'pi-sovereign', content };
}

describe('Server active-branch reads via projectActiveBranchEntries', () => {
  const tempDirs: string[] = [];
  const activeServers: OsmatServerHandle[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  async function startServer(): Promise<{ srv: OsmatServerHandle; url: string }> {
    const dataDir = makeTempDir('osmat-legacy-flat-data-');
    const workspaceDir = makeTempDir('osmat-legacy-flat-ws-');
    const srv = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');
    return { srv, url };
  }

  afterEach(async () => {
    while (activeServers.length > 0) {
      await activeServers.pop()!.shutdown();
    }
    while (tempDirs.length > 0) {
      try { rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it('preserves all entries of a legacy flat session across unpaginated, paginated, and export reads', async () => {
    const { srv, url } = await startServer();
    const entries: SessionTreeEntry[] = [
      makeEntry('f1', null, 'user', 'Legacy turn 1 user'),
      makeEntry('f2', null, 'assistant', 'Legacy turn 1 assistant'),
      makeEntry('f3', null, 'user', 'Legacy turn 2 user'),
      makeEntry('f4', null, 'assistant', 'Legacy turn 2 assistant'),
    ];
    srv.productStore.createSession({
      sessionId: 'sess_legacy_flat',
      title: 'Legacy Flat Session',
      entries,
    });

    const unpaginatedRes = await fetch(`${url}/v1/sessions/sess_legacy_flat?branch=active`);
    expect(unpaginatedRes.status).toBe(200);
    const etag = unpaginatedRes.headers.get('etag');
    expect(etag).toMatch(/^W\/"sia-/);
    const unpaginated = (await unpaginatedRes.json()) as SessionResponse;
    expect(unpaginated.ok).toBe(true);
    expect(unpaginated.session.entries.map((e) => e.id)).toEqual(['f1', 'f2', 'f3', 'f4']);

    // ETag / 304 conditional response continues to work for active-branch reads
    const notModifiedRes = await fetch(`${url}/v1/sessions/sess_legacy_flat?branch=active`, {
      headers: { 'If-None-Match': etag! },
    });
    expect(notModifiedRes.status).toBe(304);

    // Paginated active-branch read returns full totalEntries and accurate slices
    const page1 = (await (await fetch(`${url}/v1/sessions/sess_legacy_flat?branch=active&offset=0&limit=2`)).json()) as SessionResponse;
    expect(page1.ok).toBe(true);
    expect(page1.totalEntries).toBe(4);
    expect(page1.session.entries.map((e) => e.id)).toEqual(['f1', 'f2']);

    const page2 = (await (await fetch(`${url}/v1/sessions/sess_legacy_flat?branch=active&offset=2&limit=2`)).json()) as SessionResponse;
    expect(page2.ok).toBe(true);
    expect(page2.totalEntries).toBe(4);
    expect(page2.session.entries.map((e) => e.id)).toEqual(['f3', 'f4']);

    // Parity with markdown export
    const exported = (await (await fetch(`${url}/v1/sessions/sess_legacy_flat/export`)).json()) as ExportResponse;
    expect(exported.ok).toBe(true);
    for (const entry of entries) {
      expect(exported.markdown).toContain(entry.content!);
    }
  });

  it('keeps branched tree sessions, branch=all reads, and pagination unchanged', async () => {
    const { srv, url } = await startServer();
    srv.productStore.createSession({
      sessionId: 'sess_branched',
      title: 'Branched Session',
      activeLeafId: 'b2',
      entries: [
        makeEntry('r1', null, 'user', 'Root user'),
        makeEntry('a1', 'r1', 'assistant', 'Branch A reply'),
        makeEntry('a2', 'a1', 'user', 'Branch A follow-up'),
        makeEntry('b1', 'r1', 'assistant', 'Branch B reply'),
        makeEntry('b2', 'b1', 'user', 'Branch B follow-up'),
      ],
    });

    const activeUnpaginated = (await (await fetch(`${url}/v1/sessions/sess_branched?branch=active`)).json()) as SessionResponse;
    expect(activeUnpaginated.session.entries.map((e) => e.id)).toEqual(['r1', 'b1', 'b2']);

    const activePage = (await (await fetch(`${url}/v1/sessions/sess_branched?branch=active&offset=1&limit=2`)).json()) as SessionResponse;
    expect(activePage.totalEntries).toBe(3);
    expect(activePage.session.entries.map((e) => e.id)).toEqual(['b1', 'b2']);

    const allUnpaginated = (await (await fetch(`${url}/v1/sessions/sess_branched?branch=all`)).json()) as SessionResponse;
    expect(allUnpaginated.session.entries.map((e) => e.id)).toEqual(['r1', 'a1', 'a2', 'b1', 'b2']);

    const allPage = (await (await fetch(`${url}/v1/sessions/sess_branched?branch=all&offset=1&limit=3`)).json()) as SessionResponse;
    expect(allPage.totalEntries).toBe(5);
    expect(allPage.session.entries.map((e) => e.id)).toEqual(['a1', 'a2', 'b1']);
  });

  it('returns empty entries for explicit activeLeafId: null and empty sessions', async () => {
    const { srv, url } = await startServer();
    srv.productStore.createSession({
      sessionId: 'sess_null_leaf',
      title: 'Explicit Root Leaf',
      activeLeafId: null,
      entries: [
        makeEntry('n1', null, 'user', 'First'),
        makeEntry('n2', null, 'assistant', 'Second'),
      ],
    });
    srv.productStore.createSession({
      sessionId: 'sess_empty',
      title: 'Empty Session',
      entries: [],
    });

    const nullUnpaginated = (await (await fetch(`${url}/v1/sessions/sess_null_leaf?branch=active`)).json()) as SessionResponse;
    expect(nullUnpaginated.session.entries).toEqual([]);

    const nullPaginated = (await (await fetch(`${url}/v1/sessions/sess_null_leaf?branch=active&offset=0&limit=10`)).json()) as SessionResponse;
    expect(nullPaginated.totalEntries).toBe(0);
    expect(nullPaginated.session.entries).toEqual([]);

    const emptyUnpaginated = (await (await fetch(`${url}/v1/sessions/sess_empty?branch=active`)).json()) as SessionResponse;
    expect(emptyUnpaginated.session.entries).toEqual([]);

    const emptyPaginated = (await (await fetch(`${url}/v1/sessions/sess_empty?branch=active&offset=0&limit=10`)).json()) as SessionResponse;
    expect(emptyPaginated.totalEntries).toBe(0);
    expect(emptyPaginated.session.entries).toEqual([]);
  });

  it('preserves leading legacy flat prefix before a branched subtree and guards against parent cycles', async () => {
    const { srv, url } = await startServer();
    srv.productStore.createSession({
      sessionId: 'sess_mixed_prefix',
      title: 'Mixed Legacy Prefix',
      activeLeafId: 't2',
      entries: [
        makeEntry('u1', null, 'user', 'Legacy prompt 1'),
        makeEntry('a1', null, 'assistant', 'Legacy reply 1'),
        makeEntry('t1', null, 'assistant', 'Tree root assistant'),
        makeEntry('t2', 't1', 'user', 'Tree follow-up'),
      ],
    });

    const mixedUnpaginated = (await (await fetch(`${url}/v1/sessions/sess_mixed_prefix?branch=active`)).json()) as SessionResponse;
    expect(mixedUnpaginated.session.entries.map((e) => e.id)).toEqual(['u1', 'a1', 't1', 't2']);

    const mixedPaginated = (await (await fetch(`${url}/v1/sessions/sess_mixed_prefix?branch=active&offset=0&limit=10`)).json()) as SessionResponse;
    expect(mixedPaginated.totalEntries).toBe(4);
    expect(mixedPaginated.session.entries.map((e) => e.id)).toEqual(['u1', 'a1', 't1', 't2']);

    const exported = (await (await fetch(`${url}/v1/sessions/sess_mixed_prefix/export`)).json()) as ExportResponse;
    expect(exported.markdown).toContain('Legacy prompt 1');
    expect(exported.markdown).toContain('Tree follow-up');

    srv.productStore.createSession({
      sessionId: 'sess_cyclic',
      title: 'Cyclic Parent Links',
      activeLeafId: 'c2',
      entries: [
        makeEntry('c1', 'c2', 'user', 'Cycle node 1'),
        makeEntry('c2', 'c1', 'assistant', 'Cycle node 2'),
      ],
    });

    const cyclicUnpaginated = (await (await fetch(`${url}/v1/sessions/sess_cyclic?branch=active`)).json()) as SessionResponse;
    expect(cyclicUnpaginated.session.entries.map((e) => e.id)).toEqual(['c1', 'c2']);

    const cyclicPaginated = (await (await fetch(`${url}/v1/sessions/sess_cyclic?branch=active&offset=0&limit=10`)).json()) as SessionResponse;
    expect(cyclicPaginated.totalEntries).toBe(2);
    expect(cyclicPaginated.session.entries.map((e) => e.id)).toEqual(['c1', 'c2']);
  });

  it('preserves full leading flat prefix when POST /v1/sessions/:id/branch forks a continued legacy flat session', async () => {
    const { srv, url } = await startServer();
    srv.productStore.createSession({
      sessionId: 'sess_continued_flat',
      title: 'Continued Legacy Flat',
      activeLeafId: 'a3',
      entries: [
        makeEntry('f1', null, 'user', 'Secret ALPHA-42'),
        makeEntry('f2', null, 'assistant', 'Noted ALPHA-42'),
        makeEntry('f3', null, 'user', 'Turn 2 flat user'),
        makeEntry('f4', null, 'assistant', 'Turn 2 flat assistant'),
        makeEntry('u3', 'f4', 'user', 'Turn 3 parent-linked user'),
        makeEntry('a3', 'u3', 'assistant', 'Turn 3 parent-linked assistant'),
      ],
    });

    const explicitRes = await fetch(`${url}/v1/sessions/sess_continued_flat/branch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entryId: 'a3', newTitle: 'Forked Explicit' }),
    });
    expect(explicitRes.status).toBe(200);
    const explicitBody = (await explicitRes.json()) as SessionResponse;
    expect(explicitBody.ok).toBe(true);
    expect(explicitBody.session.entries.map((e) => e.id)).toEqual(['f1', 'f2', 'f3', 'f4', 'u3', 'a3']);
    expect(explicitBody.session.activeLeafId).toBe('a3');

    const implicitRes = await fetch(`${url}/v1/sessions/sess_continued_flat/branch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ newTitle: 'Forked Implicit' }),
    });
    expect(implicitRes.status).toBe(200);
    const implicitBody = (await implicitRes.json()) as SessionResponse;
    expect(implicitBody.ok).toBe(true);
    expect(implicitBody.session.entries.map((e) => e.id)).toEqual(['f1', 'f2', 'f3', 'f4', 'u3', 'a3']);

    const missingRes = await fetch(`${url}/v1/sessions/sess_continued_flat/branch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entryId: 'does-not-exist' }),
    });
    expect(missingRes.status).toBe(404);
  });

  it('preserves full prefix when branching pure flat [user1, assistant1, user2] at user2 and keeps branched active reads intact', async () => {
    const { srv, url } = await startServer();
    srv.productStore.createSession({
      sessionId: 'sess_pure_flat_user_leaf',
      title: 'Pure Flat User Leaf',
      entries: [
        makeEntry('user1', null, 'user', 'Turn 1 flat user'),
        makeEntry('assistant1', null, 'assistant', 'Turn 1 flat assistant'),
        makeEntry('user2', null, 'user', 'Turn 2 flat user'),
      ],
    });

    const branchRes = await fetch(`${url}/v1/sessions/sess_pure_flat_user_leaf/branch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entryId: 'user2', newTitle: 'Forked Pure Flat User2' }),
    });
    expect(branchRes.status).toBe(200);
    const branchBody = (await branchRes.json()) as SessionResponse;
    expect(branchBody.ok).toBe(true);
    expect(branchBody.session.entries.map((e) => e.id)).toEqual(['user1', 'assistant1', 'user2']);
    expect(branchBody.session.activeLeafId).toBe('user2');

    // Subsequent active-branch read on the forked session (with activeLeafId: 'user2') preserves the full prefix
    const activeRes = await fetch(`${url}/v1/sessions/${branchBody.session.sessionId}?branch=active`);
    expect(activeRes.status).toBe(200);
    const activeBody = (await activeRes.json()) as SessionResponse;
    expect(activeBody.session.entries.map((e) => e.id)).toEqual(['user1', 'assistant1', 'user2']);
  });

  it('rejects unknown activeLeafId with HTTP 400 on PATCH /v1/sessions/:id while accepting null, empty reset, and valid entry IDs', async () => {
    const { srv, url } = await startServer();
    srv.productStore.createSession({
      sessionId: 'sess_patch_leaf',
      title: 'Original Title',
      activeLeafId: 'e3',
      entries: [
        makeEntry('e1', null, 'user', 'Turn 1 SECRET_PROJECT_OMEGA'),
        makeEntry('e2', 'e1', 'assistant', 'Turn 1 reply'),
        makeEntry('e3', 'e2', 'user', 'Turn 2 question'),
      ],
    });

    // Reject unknown activeLeafId atomically without mutating activeLeafId or title
    const badRes = await fetch(`${url}/v1/sessions/sess_patch_leaf`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Should Not Persist', activeLeafId: 'nonexistent-leaf-999' }),
    });
    expect(badRes.status).toBe(400);
    const badBody = (await badRes.json()) as { ok: boolean; error: string; message: string };
    expect(badBody.ok).toBe(false);
    expect(badBody.error).toBe('invalid_active_leaf_id');
    expect(badBody.message).toContain('nonexistent-leaf-999');

    // Persisted session remains completely unchanged
    const afterBad = srv.productStore.getSession('sess_patch_leaf');
    expect(afterBad?.title).toBe('Original Title');
    expect(afterBad?.activeLeafId).toBe('e3');

    // Direct ProductStore.updateSession also throws InvalidActiveLeafIdError
    expect(() => srv.productStore.updateSession('sess_patch_leaf', { activeLeafId: 'missing-id' }))
      .toThrow(InvalidActiveLeafIdError);

    // Valid existing entry ID is accepted
    const validRes = await fetch(`${url}/v1/sessions/sess_patch_leaf`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ activeLeafId: 'e2' }),
    });
    expect(validRes.status).toBe(200);
    const validBody = (await validRes.json()) as SessionResponse;
    expect(validBody.session.activeLeafId).toBe('e2');

    // Explicit null (root branch) is accepted
    const nullRes = await fetch(`${url}/v1/sessions/sess_patch_leaf`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ activeLeafId: null }),
    });
    expect(nullRes.status).toBe(200);
    const nullBody = (await nullRes.json()) as SessionResponse;
    expect(nullBody.session.activeLeafId).toBeNull();

    // Active branch read returns [] for explicit null
    const nullActive = (await (await fetch(`${url}/v1/sessions/sess_patch_leaf?branch=active`)).json()) as SessionResponse;
    expect(nullActive.session.entries).toEqual([]);

    // Empty string clears activeLeafId back to undefined (follow latest)
    const resetRes = await fetch(`${url}/v1/sessions/sess_patch_leaf`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ activeLeafId: '' }),
    });
    expect(resetRes.status).toBe(200);
    const resetBody = (await resetRes.json()) as SessionResponse;
    expect(resetBody.session.activeLeafId).toBeUndefined();
  });
});

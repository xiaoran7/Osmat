/**
 * Regressions for #126: branch allowedTools & activeLeafId persistence across SQLite reopens,
 * pure O(N) tree-aware truncation preserving sibling branches, and dangling parentId safety.
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { truncateSessionTreeEntries, type PersistentChatSession } from '@osmat/protocol';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { ProductStore } from '../src/product-store.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

describe('Branch allowedTools/activeLeafId persistence & tree-aware truncation (#126)', () => {
  const tempDirs: string[] = [];
  const activeServers: OsmatServerHandle[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (activeServers.length > 0) {
      await activeServers.pop()!.shutdown();
    }
    while (tempDirs.length > 0) {
      try { rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it('guards against dangling parentId in truncateSessionTreeEntries', () => {
    const now = '2026-12-22T00:00:00.000Z';
    const entries = [
      { id: 'e1', parentId: null, timestamp: now, kind: 'user' as const, harnessMode: 'pi-sovereign' as const, content: 'root' },
      { id: 'e2', parentId: 'missing-parent', timestamp: now, kind: 'assistant' as const, harnessMode: 'pi-sovereign' as const, content: 'orphan' },
      { id: 'e3', parentId: 'e2', timestamp: now, kind: 'user' as const, harnessMode: 'pi-sovereign' as const, content: 'child' },
    ];
    const pruned = truncateSessionTreeEntries(entries, { beforeEntryId: 'e2' });
    expect(pruned?.entries.map((e) => e.id)).toEqual(['e1']);
    expect(pruned?.activeLeafId).toBe('e1');
  });

  it('persists branch allowedTools & activeLeafId and performs tree-aware truncation across SQLite reopens', async () => {
    const dataDir = makeTempDir('osmat-tree-persist-');
    const wsDir = makeTempDir('osmat-tree-ws-');
    const now = '2026-12-22T00:00:00.000Z';

    let branchId = '';
    const store1 = new ProductStore({ dataDir, workspaceRoot: wsDir });
    try {
      store1.createSession({ sessionId: 'sess_tree', title: 'Tree Session' });
      store1.allowToolInSession('sess_tree', 'read_file');
      store1.allowToolInSession('sess_tree', 'grep_search');
      store1.appendSessionEntries('sess_tree', [
        { id: 'e1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'root' },
        { id: 'e2', parentId: 'e1', timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', content: 'A1' },
        { id: 'e3', parentId: 'e2', timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'A2' },
        { id: 'e4', parentId: 'e1', timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', content: 'B1' },
        { id: 'e5', parentId: 'e4', timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'B2' },
      ]);

      const branched = store1.branchSession('sess_tree', 'e4', 'Branch B1');
      expect(branched).toBeDefined();
      branchId = branched!.sessionId;
      expect(branched!.entries.map((e) => e.id)).toEqual(['e1', 'e4']);
      expect(branched!.allowedTools).toEqual(['read_file', 'grep_search']);
      expect(branched!.activeLeafId).toBe('e4');

      const afterE2 = store1.truncateSessionEntries('sess_tree', { afterEntryId: 'e2' });
      expect(afterE2?.entries.map((e) => e.id)).toEqual(['e1', 'e2', 'e4', 'e5']);
      expect(afterE2?.activeLeafId).toBe('e2');

      const beforeE2 = store1.truncateSessionEntries('sess_tree', { beforeEntryId: 'e2' });
      expect(beforeE2?.entries.map((e) => e.id)).toEqual(['e1', 'e4', 'e5']);
      expect(beforeE2?.activeLeafId).toBe('e1');

      store1.createSession({
        sessionId: 'sess_root_cut', title: 'Root Cut',
        entries: [
          { id: 'r1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'root' },
          { id: 'r2', parentId: 'r1', timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', content: 'child' },
        ],
      });
      const rootCut = store1.truncateSessionEntries('sess_root_cut', { beforeEntryId: 'r1' });
      expect(rootCut?.entries).toEqual([]);
      expect(rootCut?.activeLeafId).toBeNull();

      store1.createSession({
        sessionId: 'sess_keep', title: 'Keep Count',
        entries: [
          { id: 'k1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: '1' },
          { id: 'k2', parentId: 'k1', timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', content: '2' },
        ],
      });
      expect(store1.truncateSessionEntries('sess_keep', { keepCount: 1 })?.activeLeafId).toBe('k1');
      const keepZero = store1.truncateSessionEntries('sess_keep', { keepCount: 0 });
      expect(keepZero?.entries).toEqual([]);
      expect(keepZero?.activeLeafId).toBeUndefined();

      await store1.flush();
    } finally {
      store1.close();
    }

    const store2 = new ProductStore({ dataDir, workspaceRoot: wsDir });
    try {
      const reopenedBranch = store2.getSession(branchId);
      expect(reopenedBranch?.entries.map((e) => e.id)).toEqual(['e1', 'e4']);
      expect(reopenedBranch?.allowedTools).toEqual(['read_file', 'grep_search']);
      expect(reopenedBranch?.activeLeafId).toBe('e4');

      const reopenedTree = store2.getSession('sess_tree');
      expect(reopenedTree?.entries.map((e) => e.id)).toEqual(['e1', 'e4', 'e5']);
      expect(reopenedTree?.activeLeafId).toBe('e1');
      expect(reopenedTree?.allowedTools).toEqual(['read_file', 'grep_search']);

      expect(store2.getSession('sess_root_cut')?.activeLeafId).toBeNull();
      expect(store2.getSession('sess_keep')?.activeLeafId).toBeUndefined();
    } finally {
      store2.close();
    }
  });

  it('preserves allowedTools & activeLeafId over HTTP branch/truncate endpoints across server restarts', async () => {
    const dataDir = makeTempDir('osmat-v2-tree-data-');
    const workspaceDir = makeTempDir('osmat-v2-tree-ws-');

    const srv1 = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true });
    activeServers.push(srv1);
    const { url: url1 } = await srv1.start(0, '127.0.0.1');

    const now = '2026-12-22T00:00:00.000Z';
    srv1.productStore.createSession({
      sessionId: 'sess_tree', title: 'Multi-branch Session',
      allowedTools: [' read_file ', 'grep_search', 'read_file'],
    });
    srv1.productStore.appendSessionEntries('sess_tree', [
      { id: 'e1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'root' },
      { id: 'e2', parentId: 'e1', timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', content: 'branch A1' },
      { id: 'e3', parentId: 'e2', timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'branch A2' },
      { id: 'e4', parentId: 'e1', timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', content: 'branch B1' },
      { id: 'e5', parentId: 'e4', timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'branch B2' },
    ]);

    const { session: branched } = (await (await fetch(`${url1}/v1/sessions/sess_tree/branch`, {
      method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ entryId: 'e4', newTitle: 'Branch B1' }),
    })).json()) as { session: PersistentChatSession };
    expect(branched.entries.map((e) => e.id)).toEqual(['e1', 'e4']);
    expect(branched.allowedTools).toEqual(['read_file', 'grep_search']);
    expect(branched.activeLeafId).toBe('e4');

    const { session: afterE2 } = (await (await fetch(`${url1}/v1/sessions/sess_tree/truncate`, {
      method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ afterEntryId: 'e2' }),
    })).json()) as { session: PersistentChatSession };
    expect(afterE2.entries.map((e) => e.id)).toEqual(['e1', 'e2', 'e4', 'e5']);
    expect(afterE2.activeLeafId).toBe('e2');

    const { session: beforeE4 } = (await (await fetch(`${url1}/v1/sessions/sess_tree/truncate`, {
      method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ beforeEntryId: 'e4' }),
    })).json()) as { session: PersistentChatSession };
    expect(beforeE4.entries.map((e) => e.id)).toEqual(['e1', 'e2']);
    expect(beforeE4.activeLeafId).toBe('e1');

    srv1.productStore.createSession({ sessionId: 'sess_flat', title: 'Legacy Flat' });
    srv1.productStore.appendSessionEntries('sess_flat', [
      { id: 'f1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'flat 1' },
      { id: 'f2', parentId: null, timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', content: 'flat 2' },
      { id: 'f3', parentId: null, timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'flat 3' },
    ]);
    const { session: flatTrunc } = (await (await fetch(`${url1}/v1/sessions/sess_flat/truncate`, {
      method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ beforeEntryId: 'f3' }),
    })).json()) as { session: PersistentChatSession };
    expect(flatTrunc.entries.map((e) => e.id)).toEqual(['f1', 'f2']);
    expect(flatTrunc.activeLeafId).toBe('f2');

    await srv1.shutdown();
    activeServers.pop();

    const srv2 = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true });
    activeServers.push(srv2);
    const { url: url2 } = await srv2.start(0, '127.0.0.1');

    const { session: reloadedBranch } = (await (await fetch(`${url2}/v1/sessions/${branched.sessionId}`)).json()) as { session: PersistentChatSession };
    expect(reloadedBranch.entries.map((e) => e.id)).toEqual(['e1', 'e4']);
    expect(reloadedBranch.allowedTools).toEqual(['read_file', 'grep_search']);
    expect(reloadedBranch.activeLeafId).toBe('e4');

    const { session: reloadedTree } = (await (await fetch(`${url2}/v1/sessions/sess_tree`)).json()) as { session: PersistentChatSession };
    expect(reloadedTree.entries.map((e) => e.id)).toEqual(['e1', 'e2']);
    expect(reloadedTree.activeLeafId).toBe('e1');
    expect(reloadedTree.allowedTools).toEqual(['read_file', 'grep_search']);
  });
});

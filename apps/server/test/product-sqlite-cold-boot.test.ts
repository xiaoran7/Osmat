/**
 * Regression tests for SQLite cold-boot lazy statement preparation, JS-side boot sorting,
 * cache reset on close, and omitted-key / shallow-clone parity in rowToSessionMeta & summaryRowToSession.
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProductSqliteEngine, tryLoadNodeSqlite } from '../src/product-sqlite.js';
import { rowToSessionMeta } from '../src/product-sqlite-schema.js';
import { summaryRowToSession } from '../src/product-store-helpers.js';
import { ProductStore } from '../src/product-store.js';

const cleanupDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch { /* ignore transient cleanup errors */ }
  }
});

describe('SQLite cold-boot lazy statement cache and row mapping contracts', () => {
  it('prepares only boot read statements on cold reopen, preserves JS sort order, and clears caches on close', async () => {
    if (!tryLoadNodeSqlite()) return;
    const dataDir = makeTempDir('osmat-lazy-boot-data-');
    const wsDir = makeTempDir('osmat-lazy-boot-ws-');

    // Seed a migrated DB with pinned, active, and archived sessions
    const seed = new ProductStore({ dataDir, workspaceRoot: wsDir });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime('2026-12-01T00:00:00.000Z');
      seed.createSession({ sessionId: 's_old', title: 'Older', pinned: false, archived: false });
      vi.setSystemTime('2026-12-01T00:01:00.000Z');
      seed.createSession({ sessionId: 's_pin', title: 'Pinned', pinned: true, archived: false });
      vi.setSystemTime('2026-12-01T00:05:00.000Z');
      seed.createSession({ sessionId: 's_arch', title: 'Archived', pinned: false, archived: true });
    } finally {
      vi.useRealTimers();
    }
    await seed.flush();
    seed.close();

    // Cold reopen: only boot read statements should be prepared, and ftsWriter stays null
    const reopened = new ProductStore({ dataDir, workspaceRoot: wsDir });
    const internal = (reopened as unknown as {
      sqlite: ProductSqliteEngine & { stmtCache: Map<string, unknown>; ftsWriter: unknown };
    }).sqlite;

    expect(internal.stmtCache.size).toBe(3);
    expect(Array.from(internal.stmtCache.keys()).sort()).toEqual([
      'getKv',
      'selectCheckpointsAll',
      'selectSessionsAll',
    ]);
    expect(internal.ftsWriter).toBeNull();

    // ProductStore still sorts pinned first, then updatedAt DESC
    expect(reopened.listSessionSummaries(true).map((s) => s.sessionId)).toEqual(['s_pin', 's_arch', 's_old']);
    expect(reopened.listSessionSummaries(false).map((s) => s.sessionId)).toEqual(['s_pin', 's_old']);

    // Subsequent search and write lazily prepare their statements and succeed
    expect(reopened.searchSessions('Pinned', 10).map((h) => h.sessionId)).toEqual(['s_pin']);
    reopened.createSession({ sessionId: 's_new', title: 'Lazy Write Session' });
    await reopened.flush();
    expect(internal.ftsWriter).not.toBeNull();
    expect(reopened.searchSessions('Lazy Write', 10).map((h) => h.sessionId)).toEqual(['s_new']);

    // close() clears statement cache and ftsWriter
    reopened.close();
    expect(internal.stmtCache.size).toBe(0);
    expect(internal.ftsWriter).toBeNull();

    // closeWithoutCheckpoint() also clears statement cache and ftsWriter
    const rawEngine = new ProductSqliteEngine(dataDir);
    const rawInternal = rawEngine as unknown as { stmtCache: Map<string, unknown>; ftsWriter: unknown };
    expect(rawInternal.stmtCache.size).toBe(1);
    rawEngine.closeWithoutCheckpoint();
    expect(rawInternal.stmtCache.size).toBe(0);
    expect(rawInternal.ftsWriter).toBeNull();
  });

  it('preserves omitted-key semantics and shallow cloning in rowToSessionMeta and summaryRowToSession', () => {
    const minimal = rowToSessionMeta({
      session_id: 's_min',
      title: 'Minimal',
      pinned: 0,
      archived: 0,
      group_id: '   ',
      workspace_label: 'ws',
      workspace_path: '',
      agent_id: 'osmat',
      assistant_id: '',
      assistant_instruction: '  ',
      strength_profile: 'auto',
      effort: '',
      generation_params_json: null,
      model_id: 'm1',
      harness_mode: 'auto',
      permission_policy: null,
      execution_plane: 'hybrid-auto',
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-01T00:00:00.000Z',
      parent_session_id: null,
      branched_from_entry_id: null,
      active_leaf_id: null,
      allowed_tools_json: '[]',
      todos_json: '[]',
      entry_count: 0,
      last_preview: '',
      has_branches: 0,
    });

    for (const key of [
      'groupId',
      'workspacePath',
      'assistantId',
      'assistantInstruction',
      'generationParams',
      'permissionPolicy',
      'parentSessionId',
      'branchedFromEntryId',
      'activeLeafId',
      'allowedTools',
    ] as const) {
      expect(key in minimal).toBe(false);
    }
    expect(minimal.hasBranches).toBe(false);

    const minSummary = summaryRowToSession(minimal, [], false);
    for (const key of ['groupId', 'workspacePath', 'generationParams', 'activeLeafId', 'allowedTools', 'summaryOnly'] as const) {
      expect(key in minSummary).toBe(false);
    }

    const rich = rowToSessionMeta({
      session_id: 's_rich',
      title: 'Rich',
      pinned: 1,
      archived: 0,
      group_id: ' grp_1 ',
      workspace_label: 'ws',
      workspace_path: '/repo',
      agent_id: 'osmat',
      assistant_id: ' asst_1 ',
      assistant_instruction: ' keep whitespace ',
      strength_profile: 'high',
      effort: 'high',
      generation_params_json: JSON.stringify({ temperature: 0.3 }),
      model_id: 'm1',
      harness_mode: 'pi-sovereign',
      permission_policy: 'plan',
      execution_plane: 'cloud-hub',
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-01T00:01:00.000Z',
      parent_session_id: 's_parent',
      branched_from_entry_id: 'e_1',
      active_leaf_id: '',
      allowed_tools_json: JSON.stringify(['read_file']),
      todos_json: JSON.stringify([{ id: 't1', title: 'Check', status: 'pending' }]),
      entry_count: 5,
      last_preview: 'hi',
      has_branches: 1,
    });

    expect(rich.groupId).toBe('grp_1');
    expect(rich.assistantId).toBe('asst_1');
    expect(rich.assistantInstruction).toBe(' keep whitespace ');
    expect('activeLeafId' in rich).toBe(true);
    expect(rich.activeLeafId).toBeNull();
    expect(rich.allowedTools).toEqual(['read_file']);

    const summary = summaryRowToSession(rich, [], true);
    expect(summary.summaryOnly).toBe(true);
    expect(summary.entryCount).toBe(5);
    expect(summary.lastPreview).toBe('hi');
    expect(summary.activeLeafId).toBeNull();

    // Shallow clones must not alias source objects/arrays
    summary.generationParams!.temperature = 0.9;
    summary.allowedTools!.push('write_file');
    summary.todos[0]!.status = 'done';
    expect(rich.generationParams!.temperature).toBe(0.3);
    expect(rich.allowedTools).toEqual(['read_file']);
    expect(rich.todos[0]!.status).toBe('pending');
  });
});

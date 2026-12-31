/**
 * Regression suite for server-computed `contextSummary` on paged `GET /v1/sessions/:id`
 * responses across hot and cold SQLite paths (Cases A, B, C, and branched sessions).
 * Author: Tanner
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CompactionPayload, PersistentChatSession, SessionContextSummary, SessionTreeEntry } from '@osmat/protocol';
import { computeActiveBranchContextSummary } from '@osmat/harness';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { ProductStore } from '../src/product-store.js';
import { ProductSqliteEngine, tryLoadNodeSqlite } from '../src/product-sqlite.js';

interface PagedSessionResponse {
  ok: boolean;
  session: PersistentChatSession & { entryCount: number };
  totalEntries: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  contextSummary?: SessionContextSummary;
}

function mkEntry(
  id: string,
  parentId: string | null,
  kind: SessionTreeEntry['kind'],
  content: string,
  extra?: Partial<SessionTreeEntry>,
): SessionTreeEntry {
  return {
    id,
    parentId,
    timestamp: '2026-12-28T00:00:00.000Z',
    kind,
    harnessMode: 'pi-sovereign',
    content,
    ...extra,
  };
}

function buildCaseAEntries(): SessionTreeEntry[] {
  const entries: SessionTreeEntry[] = [];
  for (let i = 1; i <= 180; i += 1) {
    const id = `e-${i}`;
    const parentId = i === 1 ? null : `e-${i - 1}`;
    if (i <= 80) {
      // Heavy early tool outputs outside tail-100 window (~121k tokens).
      entries.push(
        i % 2 === 1
          ? mkEntry(id, parentId, 'user', `Early prompt ${i}`, { tokenEstimate: 30 })
          : mkEntry(id, parentId, 'tool_result', 'heavy tool output', { toolName: 'exec_shell', tokenEstimate: 3_000 }),
      );
    } else {
      // Light recent turns inside tail-100 window.
      entries.push(mkEntry(id, parentId, i % 2 === 1 ? 'user' : 'assistant', `Recent turn ${i}`, { tokenEstimate: 17 }));
    }
  }
  return entries;
}

function buildCaseBEntries(): SessionTreeEntry[] {
  const entries: SessionTreeEntry[] = [];
  const fullCompaction: CompactionPayload = {
    trigger: 'threshold',
    goal: 'Early compaction',
    constraints: [],
    done: ['Early work'],
    inProgress: [],
    keyDecisions: [],
    nextSteps: [],
    readFiles: [],
    modifiedFiles: [],
    tokensBefore: 160_000,
    tokensAfter: 120_000,
    firstKeptEntryId: 'b-15',
  };
  const foldOnlyCompaction: CompactionPayload = {
    trigger: 'threshold',
    goal: 'Fold outputs',
    constraints: [],
    done: ['Folded'],
    inProgress: [],
    keyDecisions: [],
    nextSteps: [],
    readFiles: [],
    modifiedFiles: [],
    tokensBefore: 158_000,
    tokensAfter: 145_000,
    firstKeptEntryId: 'b-15',
    foldOnly: true,
    toolSchemaTokens: 2_400,
  };
  for (let i = 1; i <= 180; i += 1) {
    const id = `b-${i}`;
    const parentId = i === 1 ? null : `b-${i - 1}`;
    if (i === 20) {
      entries.push(mkEntry(id, parentId, 'compaction', 'Early full compaction', { compaction: fullCompaction }));
    } else if (i === 160) {
      entries.push(mkEntry(id, parentId, 'compaction', 'Recent foldOnly checkpoint', { compaction: foldOnlyCompaction }));
    } else if (i % 5 === 0) {
      entries.push(mkEntry(id, parentId, 'tool_result', 'tool output', { toolName: 'read_file', tokenEstimate: 400 }));
    } else {
      entries.push(mkEntry(id, parentId, i % 2 === 1 ? 'user' : 'assistant', `Turn ${i}`, { tokenEstimate: 15 }));
    }
  }
  return entries;
}

function buildCaseCEntries(): SessionTreeEntry[] {
  const entries: SessionTreeEntry[] = [];
  const legacyFullCompaction: CompactionPayload = {
    trigger: 'threshold',
    goal: 'Keep recent context',
    constraints: [],
    done: ['Phase 1'],
    inProgress: [],
    keyDecisions: [],
    nextSteps: [],
    readFiles: [],
    modifiedFiles: [],
    tokensBefore: 130_000,
    tokensAfter: 0,
    firstKeptEntryId: 'c-50',
  };
  for (let i = 1; i <= 180; i += 1) {
    const id = `c-${i}`;
    const parentId = i === 1 ? null : `c-${i - 1}`;
    if (i === 178) {
      entries.push(mkEntry(id, parentId, 'compaction', 'Summary', { compaction: legacyFullCompaction, tokenEstimate: 75 }));
    } else if (i >= 50 && i < 178) {
      entries.push(
        i % 2 === 0
          ? mkEntry(id, parentId, 'tool_result', 'kept tool', { toolName: 'exec_shell', tokenEstimate: 800 })
          : mkEntry(id, parentId, 'user', `Kept message ${i}`, { tokenEstimate: 120 }),
      );
    } else {
      entries.push(mkEntry(id, parentId, i % 2 === 1 ? 'user' : 'assistant', `Turn ${i}`, { tokenEstimate: 20 }));
    }
  }
  return entries;
}

describe('GET /v1/sessions/:id paged contextSummary', () => {
  const activeServers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (activeServers.length > 0) await activeServers.pop()!.shutdown();
    while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  async function bootServer() {
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-ctx-summary-data-'));
    const workspaceDir = await mkdtemp(join(tmpdir(), 'osmat-ctx-summary-ws-'));
    tempDirs.push(dataDir, workspaceDir);
    const srv = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true, autoStartRunner: false });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');
    return { srv, url, dataDir };
  }

  it('returns full-branch contextSummary on tail-100 responses for Cases A, B, and C', async () => {
    const { srv, url } = await bootServer();
    const cases: Array<{ id: string; entries: SessionTreeEntry[] }> = [
      { id: 'sess-case-a', entries: buildCaseAEntries() },
      { id: 'sess-case-b', entries: buildCaseBEntries() },
      { id: 'sess-case-c', entries: buildCaseCEntries() },
    ];

    for (const c of cases) {
      srv.productStore.createSession({ sessionId: c.id, title: c.id });
      srv.productStore.appendSessionEntriesFast(c.id, c.entries);

      const res = await fetch(`${url}/v1/sessions/${c.id}?branch=active&tail=1&limit=100`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as PagedSessionResponse;

      expect(body.ok).toBe(true);
      expect(body.session.entries).toHaveLength(100);
      expect(body.totalEntries).toBe(180);
      expect(body.offset).toBe(80);
      expect(body.hasMore).toBe(true);
      expect(body.contextSummary).toEqual(computeActiveBranchContextSummary(c.entries));
    }
  });

  it('prepares a linear summary for the first read after importing and after finishing a run', async () => {
    if (!tryLoadNodeSqlite()) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-ctx-summary-cold-'));
    tempDirs.push(dataDir);

    const caseAEntries = buildCaseAEntries();
    const seed = new ProductStore({ dataDir });
    seed.createSession({ sessionId: 'sess-cold-a', title: 'Cold Case A' });
    seed.appendSessionEntriesFast('sess-cold-a', caseAEntries);
    seed.createSession({ sessionId: 'continued', entries: caseAEntries });
    const ctrl = seed.registerRun('new-run', 'continued');
    const reply = mkEntry('e-181', 'e-180', 'assistant', 'reply');
    seed.appendSessionEntriesFast('continued', [reply]);
    seed.finishRun(ctrl.runId, ctrl);
    await seed.flush();
    seed.close();

    const reopened = new ProductStore({ dataDir });
    const reads = vi.spyOn(ProductSqliteEngine.prototype, 'getSessionEntries');
    try {
      const page = reopened.getSessionPage('sess-cold-a', { activeBranchOnly: true, tail: true, limit: 100 });
      expect(page).toBeDefined();
      expect(page!.session.entries).toHaveLength(100);
      expect(page!.hasMore).toBe(true);
      expect(page!.contextSummary).toEqual(computeActiveBranchContextSummary(caseAEntries));
      const continued = reopened.getSessionPage('continued', { activeBranchOnly: true, tail: true, limit: 100 });
      expect(continued?.contextSummary).toEqual(computeActiveBranchContextSummary([...caseAEntries, reply]));
      expect(reads).toHaveBeenCalledTimes(2);
      expect(reads.mock.calls.every(([, opts]) => opts?.limit === 100)).toBe(true);
      const hotIds = Array.from(reopened['history'].sessions.keys());
      expect(hotIds).toEqual([]);
    } finally {
      reads.mockRestore();
      reopened.close();
    }
  });

  it('does not let summary precomputation break writes of incomplete older records', async () => {
    if (!tryLoadNodeSqlite()) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-ctx-old-'));
    tempDirs.push(dataDir);
    const entries = buildCaseAEntries();
    Object.assign(entries[99]!, { thinkingBlocks: [{ type: 'thinking' }] });
    const seed = new ProductStore({ dataDir });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      seed.createSession({ sessionId: 'old', entries });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Skipped summary'));
      expect(seed['history'].summaries.has('old')).toBe(false);
    } finally {
      warn.mockRestore();
      seed.close();
    }
    const store = new ProductStore({ dataDir });
    try {
      expect(store.getSession('old')?.entries).toEqual(entries);
    } finally {
      store.close();
    }
  });

  it('loads only the requested page after restart and invalidates a same-ID edit even at a fixed timestamp', async () => {
    if (!tryLoadNodeSqlite()) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-ctx-cache-'));
    tempDirs.push(dataDir);
    const entries = buildCaseAEntries();
    const opts = { activeBranchOnly: true, tail: true, limit: 10 };
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-30T10:00:00Z'));
    const reads = vi.spyOn(ProductSqliteEngine.prototype, 'getSessionEntries');
    let store = new ProductStore({ dataDir });
    try {
      store.createSession({ sessionId: 'cached', entries });
      const page = store.getSessionPage('cached', opts)!;
      page.contextSummary!.toolsTokens = 0;
      expect(store.getSessionPage('cached', opts)?.contextSummary).toEqual(computeActiveBranchContextSummary(entries));
      store.close();
      store = new ProductStore({ dataDir });
      reads.mockClear();
      expect(store.getSessionPage('cached', opts)?.contextSummary).toEqual(computeActiveBranchContextSummary(entries));
      expect(reads).toHaveBeenCalledTimes(1);
      expect(reads).toHaveBeenCalledWith('cached', { tail: true, offset: 0, limit: 10 });
      entries[1] = { ...entries[1]!, tokenEstimate: 10 };
      store.appendSessionEntriesFast('cached', [entries[1]!], undefined, undefined, true);
      store.close();
      store = new ProductStore({ dataDir });
      expect(store.getSessionPage('cached', opts)?.contextSummary).toEqual(computeActiveBranchContextSummary(entries));
      store.updateSession('cached', { activeLeafId: 'e-3' });
      expect(store.getSessionPage('cached', opts)?.contextSummary).toEqual(computeActiveBranchContextSummary(entries.slice(0, 3)));
    } finally {
      reads.mockRestore();
      vi.useRealTimers();
      store.close();
    }
  });

  it('keeps a rewound linear session summary identical across hot and cold pages', async () => {
    if (!tryLoadNodeSqlite()) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-ctx-rewound-'));
    tempDirs.push(dataDir);
    const entries = [
      mkEntry('root', null, 'user', 'First'),
      mkEntry('middle', 'root', 'assistant', 'Active'),
      mkEntry('later', 'middle', 'user', 'Inactive', { tokenEstimate: 5000 }),
    ];
    const sessionId = 'rewound';
    const expected = computeActiveBranchContextSummary(entries.slice(0, 2));
    const seed = new ProductStore({ dataDir });
    seed.createSession({ sessionId, title: 'Rewound', entries, activeLeafId: 'middle' });
    try {
      expect(seed.getSessionPage(sessionId, { limit: 1, tail: true })?.contextSummary).toEqual(expected);
      await seed.flush();
    } finally {
      seed.close();
    }
    const reopened = new ProductStore({ dataDir });
    try {
      for (const options of [{ tail: true, limit: 1 }, { limit: 3 }, { limit: 3, activeBranchOnly: true }]) {
        const page = reopened.getSessionPage(sessionId, options);
        expect(page?.contextSummary).toEqual(expected);
        expect(page?.totalEntries).toBe(options.activeBranchOnly ? 2 : 3);
      }
      expect(reopened['history'].sessions.size).toBe(0);
    } finally {
      reopened.close();
    }
  });

  it('scopes contextSummary to the active branch and ignores inactive sibling branches', async () => {
    const { srv, url } = await bootServer();
    const entries: SessionTreeEntry[] = [
      mkEntry('u1', null, 'user', 'Root question', { tokenEstimate: 100 }),
      mkEntry('a-inactive', 'u1', 'assistant', 'Huge inactive branch reply', { tokenEstimate: 50_000 }),
      mkEntry('a-active', 'u1', 'assistant', 'Concise active reply', { tokenEstimate: 200 }),
      mkEntry('u2', 'a-active', 'user', 'Follow-up', { tokenEstimate: 50 }),
    ];
    srv.productStore.createSession({
      sessionId: 'sess-branched-ctx',
      title: 'Branched',
      entries,
      activeLeafId: 'u2',
    });

    const res = await fetch(`${url}/v1/sessions/sess-branched-ctx?branch=active&tail=1&limit=2`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as PagedSessionResponse;
    expect(body.session.entries.map((e) => e.id)).toEqual(['a-active', 'u2']);
    expect(body.contextSummary).toEqual({
      entryCount: 3,
      snapshotLeafId: 'u2',
      messagesTokens: 350,
      toolsTokens: 0,
    });
  });
});

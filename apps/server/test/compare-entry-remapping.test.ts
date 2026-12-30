/**
 * Osmat Server — Compare Runtime Entry Remapping Regression Tests (`compare-entry-remapping.test.ts`).
 * Verifies:
 * - Case A: Mid-run guard nudge (`Announced Step Gate`) entries and full ancestor history are preserved.
 * - Case B: Mid-run compaction `firstKeptEntryId` is remapped to `sharedUserEntryId` so projection retains it.
 * - Case C: `createCompareEntryRemapper` remaps `context_edit.targetEntryId`, drops out-of-tree `context_edit`,
 *   preserves mid-run `system_delta`, and is idempotent across incremental + batch passes.
 * Author: Tanner
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { projectActiveBranchEntries, type SessionTreeEntry } from '@osmat/protocol';
import { projectSessionBranch } from '@osmat/harness';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { createCompareEntryRemapper } from '../src/routes-compare-runtime.js';

const cleanupDirs: string[] = [];
const cleanupHubServers: OsmatServerHandle[] = [];
const cleanupWireServers: Server[] = [];

afterEach(async () => {
  for (const hub of cleanupHubServers.splice(0)) {
    await hub.shutdown();
  }
  for (const srv of cleanupWireServers.splice(0)) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  for (const dir of cleanupDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function startMockWireServer(
  handler: (model: string, req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
): Promise<{ baseUrl: string }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model?: string };
        void handler(String(body.model ?? 'unknown'), req, res);
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'bad json' }));
      }
    });
  });
  cleanupWireServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return { baseUrl: `http://127.0.0.1:${port}/v1` };
}

function writeOpenAiSse(res: ServerResponse, model: string, chunks: string[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  for (const text of chunks) {
    res.write(`data: ${JSON.stringify({
      id: `chatcmpl-${model}`,
      object: 'chat.completion.chunk',
      model,
      choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
    })}\n\n`);
  }
  res.write(`data: ${JSON.stringify({
    id: `chatcmpl-${model}`,
    object: 'chat.completion.chunk',
    model,
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
  })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

async function startTempHubServer(): Promise<{ hubUrl: string; srv: OsmatServerHandle }> {
  const dir = mkdtempSync(join(tmpdir(), 'osmat-compare-remap-'));
  cleanupDirs.push(dir);
  const srv = createOsmatServer({ dataDir: dir, workspaceDir: dir });
  cleanupHubServers.push(srv);
  const { url } = await srv.start(0, '127.0.0.1');
  return { hubUrl: url, srv };
}

function parseSseEvents(raw: string): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  for (const block of raw.split('\n\n')) {
    const dataLine = block.split('\n').find((l) => l.startsWith('data: '));
    if (!dataLine) continue;
    try {
      events.push(JSON.parse(dataLine.slice(6)) as Record<string, unknown>);
    } catch { /* ignore non-JSON */ }
  }
  return events;
}

function assertNoDanglingSessionReferences(entries: readonly SessionTreeEntry[]): void {
  const allIds = new Set(entries.map((e) => e.id));
  for (const entry of entries) {
    if (entry.parentId !== null) {
      expect(allIds.has(entry.parentId), `entry ${entry.id} has dangling parentId ${entry.parentId}`).toBe(true);
    }
    if (entry.compaction && entry.compaction.firstKeptEntryId !== null) {
      expect(
        allIds.has(entry.compaction.firstKeptEntryId),
        `compaction ${entry.id} has dangling firstKeptEntryId ${entry.compaction.firstKeptEntryId}`,
      ).toBe(true);
    }
    if (entry.contextEdit) {
      expect(
        allIds.has(entry.contextEdit.targetEntryId),
        `context_edit ${entry.id} has dangling targetEntryId ${entry.contextEdit.targetEntryId}`,
      ).toBe(true);
    }
  }
}

describe('POST /v1/runs/compare entry remapping & reference integrity', () => {
  it('preserves mid-run guard nudge entries and full ancestor history on compare branches (Case A)', async () => {
    const { hubUrl, srv } = await startTempHubServer();
    let nudgeCalls = 0;
    const { baseUrl } = await startMockWireServer((model, _req, res) => {
      if (model === 'model-nudge') {
        nudgeCalls += 1;
        if (nudgeCalls === 1) {
          writeOpenAiSse(res, model, ["I'll inspect the workspace next."]);
        } else {
          writeOpenAiSse(res, model, ['Final answer after guard nudge.']);
        }
      } else {
        writeOpenAiSse(res, model, ['Healthy single-turn sibling answer.']);
      }
    });

    srv.productStore.updateSettings({
      upstreamBaseUrl: baseUrl,
      upstreamApiKey: 'test-key',
    });

    const now = new Date().toISOString();
    const session = srv.productStore.createSession({ title: 'Compare Guard Nudge History' });
    srv.productStore.appendSessionEntries(session.sessionId, [
      { id: 'prior_u1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'omo-guarded', content: 'Prior turn question' },
      { id: 'prior_a1', parentId: 'prior_u1', timestamp: now, kind: 'assistant', harnessMode: 'omo-guarded', modelId: 'model-prior', content: 'Prior turn reply' },
    ]);

    const res = await fetch(`${hubUrl}/v1/runs/compare`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.sessionId,
        prompt: 'Compare both answers with prior history intact',
        modelIds: ['model-nudge', 'model-healthy'],
        harnessMode: 'omo-guarded',
      }),
    });

    expect(res.status).toBe(200);
    const events = parseSseEvents(await res.text());
    const startEv = events.find((e) => e.type === 'compare_start');
    const nudgeDone = events.find((e) => e.type === 'compare_target_done' && e.modelId === 'model-nudge');
    const healthyDone = events.find((e) => e.type === 'compare_target_done' && e.modelId === 'model-healthy');
    expect(nudgeCalls).toBe(2);
    expect(nudgeDone?.ok).toBe(true);
    expect(healthyDone?.ok).toBe(true);

    const updated = srv.productStore.getSession(session.sessionId)!;
    assertNoDanglingSessionReferences(updated.entries);

    const sharedUserId = String(startEv!.userEntryId);
    const nudgeLeafId = String(nudgeDone!.entryId);
    const healthyLeafId = String(healthyDone!.entryId);

    const nudgedBranch = projectActiveBranchEntries(updated.entries, nudgeLeafId);
    expect(nudgedBranch.map((e) => e.id).slice(0, 3)).toEqual(['prior_u1', 'prior_a1', sharedUserId]);
    expect(nudgedBranch.some((e) => e.kind === 'user' && e.title === 'Announced Step Gate')).toBe(true);
    expect(nudgedBranch.at(-1)?.content).toBe('Final answer after guard nudge.');

    const healthyBranch = projectActiveBranchEntries(updated.entries, healthyLeafId);
    expect(healthyBranch.map((e) => e.id).slice(0, 3)).toEqual(['prior_u1', 'prior_a1', sharedUserId]);
    expect(healthyBranch.at(-1)?.content).toBe('Healthy single-turn sibling answer.');
  });

  it('remaps mid-run compaction.firstKeptEntryId to sharedUserEntryId so projectBranchEntries retains it (Case B)', async () => {
    const { hubUrl, srv } = await startTempHubServer();
    let compactCalls = 0;
    const { baseUrl } = await startMockWireServer((model, _req, res) => {
      if (model === 'model-compact') {
        compactCalls += 1;
        if (compactCalls === 1) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'maximum context length exceeded (context_length_exceeded)' } }));
        } else {
          writeOpenAiSse(res, model, ['Compacted branch final answer.']);
        }
      } else {
        writeOpenAiSse(res, model, ['Steady sibling final answer.']);
      }
    });

    srv.productStore.updateSettings({
      upstreamBaseUrl: baseUrl,
      upstreamApiKey: 'test-key',
    });

    const now = new Date().toISOString();
    const longHistory = 'Historical context detail. '.repeat(240);
    const session = srv.productStore.createSession({ title: 'Compare Mid-Run Compaction' });
    srv.productStore.appendSessionEntries(session.sessionId, [
      { id: 'hist_u1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: `Turn 1: ${longHistory}` },
      { id: 'hist_a1', parentId: 'hist_u1', timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', modelId: 'model-prior', content: `Reply 1: ${longHistory}` },
      { id: 'hist_u2', parentId: 'hist_a1', timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: `Turn 2: ${longHistory}` },
      { id: 'hist_a2', parentId: 'hist_u2', timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', modelId: 'model-prior', content: `Reply 2: ${longHistory}` },
    ]);

    const res = await fetch(`${hubUrl}/v1/runs/compare`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.sessionId,
        prompt: 'Summarize the latest requirement concisely',
        modelIds: ['model-compact', 'model-steady'],
        harnessMode: 'pi-sovereign',
      }),
    });

    expect(res.status).toBe(200);
    const events = parseSseEvents(await res.text());
    const startEv = events.find((e) => e.type === 'compare_start');
    const compactDone = events.find((e) => e.type === 'compare_target_done' && e.modelId === 'model-compact');
    const steadyDone = events.find((e) => e.type === 'compare_target_done' && e.modelId === 'model-steady');
    expect(compactCalls).toBe(2);
    expect(compactDone?.ok).toBe(true);
    expect(steadyDone?.ok).toBe(true);

    const updated = srv.productStore.getSession(session.sessionId)!;
    assertNoDanglingSessionReferences(updated.entries);

    const sharedUserId = String(startEv!.userEntryId);
    const compactLeafId = String(compactDone!.entryId);
    const compactBranch = projectActiveBranchEntries(updated.entries, compactLeafId);
    const compactionEntry = compactBranch.find((e) => e.kind === 'compaction');
    expect(compactionEntry).toBeDefined();
    expect(compactionEntry!.compaction?.firstKeptEntryId).toBe(sharedUserId);

    const projected = projectSessionBranch(updated.entries, compactLeafId);
    expect(projected.compactionApplied).toBe(true);
    expect(projected.activeEntries.some((e) => e.id === sharedUserId)).toBe(true);
    expect(projected.activeEntries.some((e) => e.id === compactLeafId)).toBe(true);
  });

  it('remaps context_edit targetEntryId, drops out-of-tree context_edit, preserves mid-run system_delta, and is idempotent across passes (Case C)', () => {
    const now = new Date().toISOString();
    const base = { timestamp: now, harnessMode: 'pi-sovereign' as const };
    const sharedUserId = 'cmp_test_user';
    const remapper = createCompareEntryRemapper({
      sharedUserEntryId: sharedUserId,
      compareGroupId: 'cmp_test',
      requestedModelId: 'model-x',
      priorEntryIds: ['prior_u1', 'prior_a1'],
    });

    const rawDelta: SessionTreeEntry[] = [
      { ...base, id: 'syn_u0', parentId: 'prior_a1', kind: 'user', title: 'User Prompt', content: 'Hello' },
      { ...base, id: 'syn_sd0', parentId: 'syn_u0', kind: 'system_delta', title: 'System Delta', content: 'init' },
      {
        ...base,
        id: 'ce_syn',
        parentId: 'syn_sd0',
        kind: 'context_edit',
        contextEdit: { targetEntryId: 'syn_u0', action: 'fold', foldedSummary: '[folded]', savedTokens: 50 },
      },
      {
        ...base,
        id: 'ce_orphan',
        parentId: 'ce_syn',
        kind: 'context_edit',
        contextEdit: { targetEntryId: 'outside_missing_id', action: 'omit', savedTokens: 30 },
      },
      {
        ...base,
        id: 'cmp_mid',
        parentId: 'ce_orphan',
        kind: 'compaction',
        content: 'Checkpoint',
        compaction: {
          trigger: 'overflow-recovery',
          goal: 'Compare',
          constraints: [],
          done: [],
          inProgress: [],
          keyDecisions: [],
          nextSteps: [],
          readFiles: [],
          modifiedFiles: [],
          tokensBefore: 2000,
          tokensAfter: 400,
          firstKeptEntryId: 'syn_sd0',
        },
      },
      { ...base, id: 'mid_sd', parentId: 'cmp_mid', kind: 'system_delta', title: 'Tool Surface Update', content: 'mid-run' },
      { ...base, id: 'mid_nudge', parentId: 'mid_sd', kind: 'user', title: 'Announced Step Gate', content: 'Continue', toolStatus: 'blocked' },
      { ...base, id: 'a_final', parentId: 'mid_nudge', kind: 'assistant', content: 'Final answer' },
    ];

    // Pass 1: incremental (simulating onEntry)
    const pass1 = rawDelta.flatMap((entry) => remapper.remap([entry]));
    // Pass 2: full batch (simulating final deltaEntries)
    const pass2 = remapper.remap(rawDelta);

    expect(pass2).toEqual(pass1);
    expect(pass1.map((e) => e.id)).toEqual(['ce_syn', 'cmp_mid', 'mid_sd', 'mid_nudge', 'a_final']);
    expect(pass1.find((e) => e.id === 'ce_syn')?.parentId).toBe(sharedUserId);
    expect(pass1.find((e) => e.id === 'ce_syn')?.contextEdit?.targetEntryId).toBe(sharedUserId);
    expect(pass1.find((e) => e.id === 'cmp_mid')?.parentId).toBe('ce_syn');
    expect(pass1.find((e) => e.id === 'cmp_mid')?.compaction?.firstKeptEntryId).toBe(sharedUserId);
    expect(pass1.find((e) => e.id === 'mid_sd')?.parentId).toBe('cmp_mid');
    expect(pass1.find((e) => e.id === 'mid_nudge')?.parentId).toBe('mid_sd');
    expect(pass1.find((e) => e.id === 'a_final')?.parentId).toBe('mid_nudge');

    const fullTree: SessionTreeEntry[] = [
      { ...base, id: 'prior_u1', parentId: null, kind: 'user', content: 'Prior' },
      { ...base, id: 'prior_a1', parentId: 'prior_u1', kind: 'assistant', content: 'Prior reply' },
      { ...base, id: sharedUserId, parentId: 'prior_a1', kind: 'user', content: 'Hello', compareGroupId: 'cmp_test' },
      ...pass1,
    ];
    assertNoDanglingSessionReferences(fullTree);
    const branch = projectActiveBranchEntries(fullTree, 'a_final');
    expect(branch.map((e) => e.id)).toEqual(['prior_u1', 'prior_a1', sharedUserId, 'ce_syn', 'cmp_mid', 'mid_sd', 'mid_nudge', 'a_final']);
  });
});

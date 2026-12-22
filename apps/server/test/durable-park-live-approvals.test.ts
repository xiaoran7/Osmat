import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolApprovalDecision, WireStreamFn } from '@osmat/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { ProductStore } from '../src/product-store.js';

const tempDirs: string[] = [];
const activeServers: OsmatServerHandle[] = [];

function makeTmpDir(prefix = 'osmat-durable-park-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    await srv.shutdown().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

const jsonHeaders = { 'Content-Type': 'application/json' };

describe('Durable park with keyed live approvals', () => {
  it('Scenario B: tracks concurrent approvals on the same runId independently by approvalId and toolCallId', async () => {
    const store = new ProductStore();
    store.registerRun('run_concurrent_1', 'sess_concurrent_1');

    let p1Settled = false;
    let p2Settled = false;
    let p1Decision: ToolApprovalDecision | null = null;
    let p2Decision: ToolApprovalDecision | null = null;

    const p1 = new Promise<ToolApprovalDecision>((resolve) => {
      store.setPendingApproval('run_concurrent_1', {
        approvalId: 'appr_A',
        toolCallId: 'tc_A',
        toolName: 'exec_shell',
        input: { command: 'echo A' },
        code: 'STRICT_POLICY',
        reason: 'Confirm command A',
        risk: 'high',
        createdAt: new Date().toISOString(),
        resolve: (d) => { p1Settled = true; p1Decision = d; resolve(d); },
      });
    });

    const p2 = new Promise<ToolApprovalDecision>((resolve) => {
      store.setPendingApproval('run_concurrent_1', {
        approvalId: 'appr_B',
        toolCallId: 'tc_B',
        toolName: 'write_file',
        input: { path: 'a.txt', content: 'hi' },
        code: 'STRICT_POLICY',
        reason: 'Confirm write B',
        risk: 'high',
        createdAt: new Date().toISOString(),
        resolve: (d) => { p2Settled = true; p2Decision = d; resolve(d); },
      });
    });

    const activeBefore = store.listActiveRuns('sess_concurrent_1');
    expect(activeBefore).toHaveLength(1);
    expect(activeBefore[0]!.status).toBe('awaiting_approval');
    expect(activeBefore[0]!.pendingApproval?.approvalId).toBe('appr_A');
    expect(activeBefore[0]!.pendingApprovals.map((p) => p.approvalId)).toEqual(['appr_A', 'appr_B']);

    // Resolve appr_A by approvalId — must not clobber appr_B
    const resA = store.resolvePendingApproval('appr_A', { approved: true });
    expect(resA.found).toBe(true);
    expect(resA.approval?.approvalId).toBe('appr_A');
    await p1;
    expect(p1Settled).toBe(true);
    expect(p1Decision).toEqual({ approved: true });
    expect(p2Settled).toBe(false);

    const activeMid = store.listActiveRuns('sess_concurrent_1');
    expect(activeMid[0]!.status).toBe('awaiting_approval');
    expect(activeMid[0]!.pendingApproval?.approvalId).toBe('appr_B');
    expect(activeMid[0]!.pendingApprovals.map((p) => p.approvalId)).toEqual(['appr_B']);

    // Resolve appr_B by toolCallId — transitions status back to running
    const resB = store.resolvePendingApproval('tc_B', { approved: false, reason: 'denied-by-owner' });
    expect(resB.found).toBe(true);
    expect(resB.approval?.approvalId).toBe('appr_B');
    await p2;
    expect(p2Settled).toBe(true);
    expect(p2Decision).toEqual({ approved: false, reason: 'denied-by-owner' });

    const activeAfter = store.listActiveRuns('sess_concurrent_1');
    expect(activeAfter[0]!.status).toBe('running');
    expect(activeAfter[0]!.pendingApproval).toBeNull();
    expect(activeAfter[0]!.pendingApprovals).toEqual([]);
  });

  it('Scenario A: preserves parked approvals across server restart, resumes run on POST /v1/approvals/:id, and blocks duplicates', async () => {
    const dir = makeTmpDir();
    const dataDir = join(dir, 'data');
    const wsDir = join(dir, 'ws');
    mkdirSync(wsDir, { recursive: true });

    const streamTurnBeforeRestart: WireStreamFn = async (req) => ({
      ok: true,
      protocolUsed: 'anthropic-messages',
      resolvedModel: req.model.id,
      resolvedProvider: 'anthropic',
      ttftMs: 2,
      text: '',
      thinking: '',
      toolCalls: [{ id: 'tc_restart_1', name: 'exec_shell', input: { command: 'echo durable-park-ok' } }],
      stopReason: 'tool_use',
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });

    const srv1 = await createOsmatServer({
      port: 0,
      workspaceDir: wsDir,
      dataDir,
      skipAdbProbe: true,
      streamTurnOverride: streamTurnBeforeRestart,
    });
    activeServers.push(srv1);
    const { url: base1 } = await srv1.start(0);

    // Start a live run that will pause on strict approval gate
    const sseController = new AbortController();
    const sseRes = await fetch(`${base1}/v1/runs/stream`, {
      method: 'POST',
      headers: jsonHeaders,
      signal: sseController.signal,
      body: JSON.stringify({
        runId: 'run_restart_1',
        sessionId: 'sess_restart_1',
        prompt: 'Run echo command',
        modelId: 'anthropic/claude-opus-4-6',
        harnessMode: 'omo-guarded',
        permissionPolicy: 'strict',
        enableApprovals: true,
      }),
    });
    expect(sseRes.status).toBe(200);

    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let acc = '';
    let approvalId = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      acc += decoder.decode(value, { stream: true });
      if (acc.includes('event: approval_needed')) {
        const match = /"approvalId"\s*:\s*"([^"]+)"/.exec(acc);
        if (match?.[1]) {
          approvalId = match[1];
          break;
        }
      }
    }
    expect(approvalId).toBeTruthy();

    // Confirm durable ticket was recorded in OsmatHubStore
    expect(srv1.store.listParkedRuns().some((t) => t.runId === 'run_restart_1' && t.status === 'parked')).toBe(true);

    // Detach SSE reader and simulate server restart over the same SQLite dataDir
    sseController.abort();
    await reader.cancel().catch(() => {});
    await srv1.shutdown();
    activeServers.pop();

    // Boot server 2 over the same SQLite dataDir
    let continuationCalls = 0;
    const streamTurnAfterRestart: WireStreamFn = async (req) => {
      continuationCalls += 1;
      return {
        ok: true,
        protocolUsed: 'anthropic-messages',
        resolvedModel: req.model.id,
        resolvedProvider: 'anthropic',
        ttftMs: 2,
        text: 'resumed-after-restart-ok',
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 90, outputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };

    const srv2 = await createOsmatServer({
      port: 0,
      workspaceDir: wsDir,
      dataDir,
      skipAdbProbe: true,
      streamTurnOverride: streamTurnAfterRestart,
    });
    activeServers.push(srv2);
    const { url: base2 } = await srv2.start(0);

    // GET /v1/runs/active immediately surfaces persisted parked run after restart
    const activeRes = await fetch(`${base2}/v1/runs/active?sessionId=sess_restart_1`);
    expect(activeRes.status).toBe(200);
    const activeJson = (await activeRes.json()) as {
      ok: boolean;
      runs: Array<{
        runId: string;
        sessionId: string;
        status: string;
        parked?: boolean;
        pendingApproval: { approvalId: string; toolCallId: string; toolName: string } | null;
        pendingApprovals: Array<{ approvalId: string; toolCallId: string }>;
      }>;
    };
    expect(activeJson.runs).toHaveLength(1);
    expect(activeJson.runs[0]!.runId).toBe('run_restart_1');
    expect(activeJson.runs[0]!.status).toBe('awaiting_approval');
    expect(activeJson.runs[0]!.parked).toBe(true);
    expect(activeJson.runs[0]!.pendingApproval?.approvalId).toBe(approvalId);
    expect(activeJson.runs[0]!.pendingApprovals).toHaveLength(1);

    // Approve persisted request after restart -> resumes execution
    const apprRes = await fetch(`${base2}/v1/approvals/${encodeURIComponent(approvalId)}`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ approved: true, allowInSession: true }),
    });
    expect(apprRes.status).toBe(200);
    const apprJson = (await apprRes.json()) as {
      ok: boolean;
      resumed: boolean;
      restarted?: boolean;
      runId?: string;
      sessionId?: string;
      ticket?: { status: string };
      approval?: { status: string };
    };
    expect(apprJson.ok).toBe(true);
    expect(apprJson.resumed).toBe(true);
    expect(apprJson.restarted).toBe(true);
    expect(apprJson.runId).toBe('run_restart_1');
    expect(apprJson.sessionId).toBe('sess_restart_1');
    expect(apprJson.ticket?.status).toBe('resumed');
    expect(apprJson.approval?.status).toBe('approved');

    // Wait for resumed background loop to persist assistant output
    const deadline = Date.now() + 5_000;
    let persistedAssistant = false;
    while (Date.now() < deadline) {
      const sess = srv2.productStore.getSession('sess_restart_1');
      if (sess?.entries.some((e) => e.kind === 'assistant' && e.content?.includes('resumed-after-restart-ok'))) {
        persistedAssistant = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(persistedAssistant).toBe(true);
    expect(continuationCalls).toBe(1);
    expect(srv2.productStore.getSession('sess_restart_1')?.allowedTools).toContain('exec_shell');

    // Duplicate POST /v1/approvals/:id returns deterministic 409 conflict without launching a second run
    const dupRes = await fetch(`${base2}/v1/approvals/${encodeURIComponent(approvalId)}`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ approved: true }),
    });
    expect(dupRes.status).toBe(409);
    const dupJson = (await dupRes.json()) as { ok: boolean; error: string };
    expect(dupJson.ok).toBe(false);
    expect(dupJson.error).toBe('already_resumed');
    expect(continuationCalls).toBe(1);
  });

  it('returns 503 when upstream credentials are missing on post-restart resume and 409 when ticket is expired', async () => {
    const dir = makeTmpDir();
    const dataDir = join(dir, 'data');
    const wsDir = join(dir, 'ws');
    mkdirSync(wsDir, { recursive: true });

    const srv1 = await createOsmatServer({
      port: 0,
      workspaceDir: wsDir,
      dataDir,
      skipAdbProbe: true,
      streamTurnOverride: async (req) => ({
        ok: true,
        protocolUsed: 'anthropic-messages',
        resolvedModel: req.model.id,
        resolvedProvider: 'anthropic',
        ttftMs: 2,
        text: '',
        thinking: '',
        toolCalls: [{ id: 'tc_err_1', name: 'exec_shell', input: { command: 'echo hi' } }],
        stopReason: 'tool_use',
        usage: { inputTokens: 50, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
      }),
    });
    activeServers.push(srv1);
    const { url: base1 } = await srv1.start(0);

    const sseController = new AbortController();
    const sseRes = await fetch(`${base1}/v1/runs/stream`, {
      method: 'POST',
      headers: jsonHeaders,
      signal: sseController.signal,
      body: JSON.stringify({
        runId: 'run_err_1',
        sessionId: 'sess_err_1',
        prompt: 'Run echo',
        modelId: 'anthropic/claude-opus-4-6',
        harnessMode: 'omo-guarded',
        permissionPolicy: 'strict',
        enableApprovals: true,
      }),
    });
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let acc = '';
    let approvalId = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      acc += decoder.decode(value, { stream: true });
      const match = /"approvalId"\s*:\s*"([^"]+)"/.exec(acc);
      if (match?.[1]) {
        approvalId = match[1];
        break;
      }
    }
    expect(approvalId).toBeTruthy();
    sseController.abort();
    await reader.cancel().catch(() => {});
    await srv1.shutdown();
    activeServers.pop();

    // Restart WITHOUT streamTurnOverride and WITHOUT upstream URL -> must return 503 honestly
    const srv2 = await createOsmatServer({
      port: 0,
      workspaceDir: wsDir,
      dataDir,
      skipAdbProbe: true,
    });
    activeServers.push(srv2);
    const { url: base2 } = await srv2.start(0);

    const missingCredsRes = await fetch(`${base2}/v1/approvals/${encodeURIComponent(approvalId)}`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ approved: true }),
    });
    expect(missingCredsRes.status).toBe(503);
    const missingCredsJson = (await missingCredsRes.json()) as { ok: boolean; error: string };
    expect(missingCredsJson.ok).toBe(false);
    expect(missingCredsJson.error).toBe('upstream_credentials_missing');

    // Expiring session parks (e.g. via truncate) causes 409 park_ticket_expired
    srv2.productStore.truncateSessionEntries('sess_err_1', { keepCount: 0 });
    const expiredRes = await fetch(`${base2}/v1/approvals/${encodeURIComponent(approvalId)}`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ approved: true }),
    });
    expect(expiredRes.status).toBe(409);
    const expiredJson = (await expiredRes.json()) as { ok: boolean; error: string };
    expect(expiredJson.ok).toBe(false);
    expect(expiredJson.error).toBe('park_ticket_expired');
  });
});

import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WireStreamFn } from '@osmat/protocol';
import { createHardwareApprovalRequest, signHardwareApproval } from '@osmat/mobile-bridge';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';

const tmpDirs: string[] = [];
const activeServers: OsmatServerHandle[] = [];

function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'osmat-appr-scope-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()!.shutdown().catch(() => {});
  }
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Native approval scoping, terminal cleanup, and strict 400/409 semantics', () => {
  it('scopes resolvePendingApproval by (sessionId, runId, toolCallId) and rejects mismatches/ambiguity with HTTP 409', async () => {
    const dir = makeTmp();
    const srv = createOsmatServer({ dataDir: dir, workspaceDir: dir, skipAdbProbe: true });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const ctrlA = srv.productStore.registerRun('run_a', 'sess_a');
    const ctrlB = srv.productStore.registerRun('run_b', 'sess_b');
    let decA: { approved: boolean } | null = null;
    let decB: { approved: boolean } | null = null;

    srv.productStore.setPendingApproval('run_a', {
      approvalId: 'apr_a',
      toolCallId: 'shared_call_1',
      toolName: 'exec_shell',
      input: { command: 'echo A' },
      code: 'POLICY',
      reason: 'Confirm A',
      risk: 'high',
      createdAt: new Date().toISOString(),
      resolve: (d) => { decA = d; },
    });
    srv.productStore.setPendingApproval('run_b', {
      approvalId: 'apr_b',
      toolCallId: 'shared_call_1',
      toolName: 'exec_shell',
      input: { command: 'echo B' },
      code: 'POLICY',
      reason: 'Confirm B',
      risk: 'high',
      createdAt: new Date().toISOString(),
      resolve: (d) => { decB = d; },
    });

    // 1. Legacy unscoped call while two active runs share toolCallId -> 409 ambiguous
    const ambigRes = await fetch(`${url}/v1/approvals/shared_call_1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approved: true }),
    });
    expect(ambigRes.status).toBe(409);
    const ambigJson = (await ambigRes.json()) as { error: string };
    expect(ambigJson.error).toBe('ambiguous_tool_call_id');
    expect(decA).toBeNull();
    expect(decB).toBeNull();

    // 2. Mismatched scope -> 409 scope_mismatch
    const mismatchRes = await fetch(`${url}/v1/approvals/apr_a`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approved: true, sessionId: 'sess_b', runId: 'run_b' }),
    });
    expect(mismatchRes.status).toBe(409);
    const mismatchJson = (await mismatchRes.json()) as { error: string };
    expect(mismatchJson.error).toBe('scope_mismatch');
    expect(decA).toBeNull();
    expect(decB).toBeNull();

    // 3. Scoped call for Session B resolves ONLY Session B, leaving Session A paused
    const scopedB = await fetch(`${url}/v1/approvals/shared_call_1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approved: true, sessionId: 'sess_b', runId: 'run_b' }),
    });
    expect(scopedB.status).toBe(200);
    const scopedBJson = (await scopedB.json()) as { ok: boolean; resumed: boolean; runId: string; sessionId: string };
    expect(scopedBJson).toMatchObject({ ok: true, resumed: true, runId: 'run_b', sessionId: 'sess_b' });
    expect(decB).toEqual({ approved: true, allowInSession: false, reason: undefined });
    expect(decA).toBeNull();

    // 4. Now only Session A has shared_call_1 -> legacy unscoped call succeeds (backward compatibility)
    const legacyA = await fetch(`${url}/v1/approvals/shared_call_1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approved: false }),
    });
    expect(legacyA.status).toBe(200);
    expect(decA).toEqual({ approved: false, allowInSession: false, reason: undefined });

    srv.productStore.finishRun('run_a', ctrlA);
    srv.productStore.finishRun('run_b', ctrlB);
  });

  it('rejects malformed approved payloads with HTTP 400 and throws in signHardwareApproval instead of coercing to Deny', async () => {
    const dir = makeTmp();
    const srv = createOsmatServer({ dataDir: dir, workspaceDir: dir, skipAdbProbe: true });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const pending = createHardwareApprovalRequest({
      runId: 'run_bad_1',
      action: 'exec_shell',
      detail: 'Test strict bool',
      risk: 'high',
      signer: 'Desktop_Owner_Confirm',
      nonce: 'tc_bad:1',
    });
    expect(() => signHardwareApproval(pending, undefined as unknown as boolean)).toThrow(TypeError);
    expect(() => signHardwareApproval(pending, 'true' as unknown as boolean)).toThrow(TypeError);
    expect(() => signHardwareApproval(pending, 1 as unknown as boolean)).toThrow(TypeError);

    const ctrl = srv.productStore.registerRun('run_bad_1', 'sess_bad_1');
    let resolved = false;
    srv.store.upsertApproval(pending);
    srv.productStore.setPendingApproval('run_bad_1', {
      approvalId: pending.approvalId,
      toolCallId: 'tc_bad',
      toolName: 'exec_shell',
      input: {},
      code: 'POLICY',
      reason: 'Confirm',
      risk: 'high',
      createdAt: pending.createdAt,
      resolve: () => { resolved = true; },
    });

    for (const badBody of [{}, { approved: 'true' }, { approved: 'false' }, { approved: 1 }, { approved: null }, { decision: 'approved' }]) {
      const res = await fetch(`${url}/v1/approvals/${pending.approvalId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(badBody),
      });
      expect(res.status).toBe(400);
      const json = (await res.json()) as { error: string };
      expect(json.error).toBe('invalid_approval_payload');
    }
    expect(resolved).toBe(false);
    expect(srv.store.getApproval(pending.approvalId)?.status).toBe('pending');

    srv.productStore.finishRun('run_bad_1', ctrl);
  });

  it('transitions open pending store approvals to aborted on run abort and returns HTTP 409 on stale re-post', async () => {
    const dir = makeTmp();
    const wsDir = join(dir, 'ws');
    const dataDir = join(dir, 'data');
    mkdirSync(wsDir, { recursive: true });

    const streamTurnOverride: WireStreamFn = async (req) => ({
      ok: true,
      protocolUsed: 'anthropic-messages',
      stopReason: 'tool_use',
      thinking: '',
      text: '',
      toolCalls: [{ id: 'tc_abort_1', name: 'exec_shell', input: { command: 'rm -rf tmp_demo' } }],
      resolvedModel: req.model.id,
      resolvedProvider: 'anthropic',
      ttftMs: 2,
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });

    const srv = createOsmatServer({
      dataDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
      streamTurnOverride,
    });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // Start a real run that pauses in createApprovalWaiter
    const streamPromise = fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        runId: 'run_abort_live',
        sessionId: 'sess_abort_live',
        prompt: 'Run dangerous shell command',
        harnessMode: 'omo-guarded',
        permissionPolicy: 'strict',
        enableApprovals: true,
        modelId: 'anthropic/claude-opus-4-6',
      }),
    });

    let approvalId = '';
    const deadline = Date.now() + 5_000;
    while (!approvalId && Date.now() < deadline) {
      const activeJson = (await (await fetch(`${url}/v1/runs/active?sessionId=sess_abort_live`)).json()) as {
        runs: Array<{ pendingApproval?: { approvalId: string } | null }>;
      };
      approvalId = activeJson.runs[0]?.pendingApproval?.approvalId ?? '';
      if (!approvalId) await new Promise((r) => setTimeout(r, 25));
    }
    expect(approvalId).toBeTruthy();
    expect(srv.store.getApproval(approvalId)?.status).toBe('pending');

    // Abort the run while waiting for approval
    const abortRes = await fetch(`${url}/v1/runs/run_abort_live/abort`, { method: 'POST' });
    expect(abortRes.status).toBe(200);
    await (await streamPromise).text();

    // Store record must be transitioned out of 'pending' to 'aborted'
    expect(srv.store.getApproval(approvalId)?.status).toBe('aborted');

    // Re-posting to the aborted approval must return HTTP 409 and NOT overwrite it
    const repostRes = await fetch(`${url}/v1/approvals/${approvalId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approved: true, sessionId: 'sess_abort_live', runId: 'run_abort_live' }),
    });
    expect(repostRes.status).toBe(409);
    const repostJson = (await repostRes.json()) as { error: string };
    expect(repostJson.error).toBe('approval_already_resolved');
    expect(srv.store.getApproval(approvalId)?.status).toBe('aborted');

    // Orphan Desktop_Owner_Confirm pending record with no active waiter -> HTTP 409
    const orphan = createHardwareApprovalRequest({
      runId: 'run_gone',
      action: 'exec_shell',
      detail: 'Orphaned after restart',
      risk: 'high',
      signer: 'Desktop_Owner_Confirm',
      nonce: 'orphan:1',
    });
    srv.store.upsertApproval(orphan);
    const orphanRes = await fetch(`${url}/v1/approvals/${orphan.approvalId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approved: true }),
    });
    expect(orphanRes.status).toBe(409);
    const orphanJson = (await orphanRes.json()) as { error: string };
    expect(orphanJson.error).toBe('approval_no_active_waiter');
  });
});

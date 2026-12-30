import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WireStreamFn } from '@osmat/protocol';
import { createHardwareApprovalRequest } from '@osmat/mobile-bridge';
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

  it('rejects malformed non-boolean approved payloads with HTTP 400 without resolving pending approvals', async () => {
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

  it('transitions open pending store approvals to declined on run abort and rejects stale re-post or orphan Desktop_Owner_Confirm with HTTP 409', async () => {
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
      toolCalls: [{ id: 'tc_abort_1', name: 'exec_shell', input: { command: 'rm -rf tmp_demo' }, inputJson: '{"command":"rm -rf tmp_demo"}' }],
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

    // Store record is transitioned out of 'pending' to 'declined' by finishDecision
    expect(srv.store.getApproval(approvalId)?.status).toBe('declined');

    // Re-posting to the resolved approval must return HTTP 409 and NOT overwrite it
    const repostRes = await fetch(`${url}/v1/approvals/${approvalId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approved: true, sessionId: 'sess_abort_live', runId: 'run_abort_live' }),
    });
    expect(repostRes.status).toBe(409);
    const repostJson = (await repostRes.json()) as { error: string };
    expect(repostJson.error).toBe('approval_already_resolved');
    expect(srv.store.getApproval(approvalId)?.status).toBe('declined');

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

  it('rejects orphaned run-bound StrongBox_EC_P256 approvals across restart with HTTP 409 and keeps them unsigned', async () => {
    const dir = makeTmp();
    const wsDir = join(dir, 'ws');
    const dataDir = join(dir, 'data');
    mkdirSync(wsDir, { recursive: true });

    const srv1 = createOsmatServer({ dataDir, workspaceDir: wsDir, skipAdbProbe: true });
    activeServers.push(srv1);
    const { createDetachedRunEventSink } = await import('../src/product-run-stream.js');

    const ctrl = srv1.productStore.registerRun('run_cashier_orphan', 'sess_cashier_orphan');
    const fakeRes = { writableEnded: false, write: () => true, end: () => {}, on: () => {}, off: () => {} } as unknown as import('node:http').ServerResponse;
    const sink = createDetachedRunEventSink({
      runId: 'run_cashier_orphan',
      runCtrl: ctrl,
      sessionId: 'sess_cashier_orphan',
      res: fakeRes,
      store: srv1.store,
      options: { productStore: srv1.productStore, workspaceDir: wsDir },
    });
    const waiter = sink.createApprovalWaiter(() => 1, ctrl.abortController.signal);
    const pendingPromise = waiter({
      toolCallId: 'tc_cashier_1',
      toolName: 'mobile_tap',
      input: { x: 100, y: 200 },
      code: 'CASHIER_HARD_FENCE',
      reason: 'Confirm payment handoff',
      risk: 'critical',
    });
    await Promise.resolve();
    const approvalId = srv1.productStore.getActiveRun('run_cashier_orphan')!.pendingApproval!.approvalId;
    expect(srv1.store.getApproval(approvalId)?.signer).toBe('StrongBox_EC_P256');
    expect(srv1.store.getApproval(approvalId)?.status).toBe('pending');

    // Flush state.json while the waiter is still pending to simulate a crash/restart
    await srv1.store.flush();
    sink.cleanup();
    // Clean up srv1 without overwriting the flushed pending record by removing srv1 from activeServers after shutdown
    srv1.productStore.finishRun('run_cashier_orphan', ctrl);
    await pendingPromise;
    await srv1.shutdown();
    activeServers.pop();

    // Restore the pending waiter-backed record into a fresh server instance (simulating restart with persisted pending approval)
    const srv2 = createOsmatServer({ dataDir, workspaceDir: wsDir, skipAdbProbe: true });
    activeServers.push(srv2);
    const { url } = await srv2.start(0, '127.0.0.1');
    const persisted = srv2.store.getApproval(approvalId);
    expect(persisted).toBeDefined();
    srv2.store.upsertApproval({ ...persisted!, status: 'pending', signatureHex: undefined });

    const orphanRes = await fetch(`${url}/v1/approvals/${encodeURIComponent(approvalId)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approved: true }),
    });
    expect(orphanRes.status).toBe(409);
    const orphanJson = (await orphanRes.json()) as { ok: boolean; error: string };
    expect(orphanJson).toMatchObject({ ok: false, error: 'approval_no_active_waiter' });
    expect(srv2.store.getApproval(approvalId)?.status).toBe('pending');
    expect(srv2.store.getApproval(approvalId)?.signatureHex).toBeUndefined();

    // Scoped POST for an orphaned StrongBox_EC_P256 record without requiresWaiter also returns 409
    const scopedOrphan = createHardwareApprovalRequest({
      runId: 'run_scoped_gone',
      action: 'mobile_tap',
      detail: 'CASHIER_HARD_FENCE: confirm',
      risk: 'critical',
      signer: 'StrongBox_EC_P256',
      nonce: 'scoped-orphan:1',
    });
    srv2.store.upsertApproval(scopedOrphan);
    const scopedRes = await fetch(`${url}/v1/approvals/${encodeURIComponent(scopedOrphan.approvalId)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approved: true, runId: 'run_scoped_gone', sessionId: 'sess_scoped_gone' }),
    });
    expect(scopedRes.status).toBe(409);
    expect(((await scopedRes.json()) as { error: string }).error).toBe('approval_no_active_waiter');
    expect(srv2.store.getApproval(scopedOrphan.approvalId)?.status).toBe('pending');
  });

  it('honors mid-run PATCH /v1/sessions/:id allowedTools revocation on subsequent turns of an active run', async () => {
    const dir = makeTmp();
    const wsDir = join(dir, 'ws');
    const dataDir = join(dir, 'data');
    mkdirSync(wsDir, { recursive: true });
    let turn = 0;
    let url = '';
    const sessionId = 'sess_live_revoke_http';
    const baseTurn = (req: Parameters<WireStreamFn>[0]) => ({
      ok: true as const,
      protocolUsed: 'anthropic-messages' as const,
      resolvedModel: req.model.id,
      resolvedProvider: 'anthropic',
      ttftMs: 2,
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });
    const streamTurnOverride: WireStreamFn = async (req) => {
      turn += 1;
      if (turn === 1) {
        return {
          ...baseTurn(req),
          text: '',
          toolCalls: [
            { id: 'tc_w1', name: 'write_file', input: { path: 'a.txt', content: 'turn1' }, inputJson: '{"path":"a.txt","content":"turn1"}' },
          ],
          stopReason: 'tool_use',
        };
      }
      if (turn === 2) {
        const patchRes = await fetch(`${url}/v1/sessions/${encodeURIComponent(sessionId)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ allowedTools: [] }),
        });
        expect(patchRes.status).toBe(200);
        return {
          ...baseTurn(req),
          text: '',
          toolCalls: [
            { id: 'tc_w2', name: 'write_file', input: { path: 'b.txt', content: 'turn2' }, inputJson: '{"path":"b.txt","content":"turn2"}' },
          ],
          stopReason: 'tool_use',
        };
      }
      return { ...baseTurn(req), text: 'Done.', toolCalls: [], stopReason: 'end_turn' };
    };

    const srv = createOsmatServer({
      dataDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
      streamTurnOverride,
    });
    activeServers.push(srv);
    ({ url } = await srv.start(0, '127.0.0.1'));

    srv.productStore.createSession({
      sessionId,
      title: 'Live Revoke Session',
      modelId: 'anthropic/claude-opus-4-6',
      harnessMode: 'omo-guarded',
      workspacePath: wsDir,
    });
    srv.productStore.allowToolInSession(sessionId, 'write_file');

    const streamPromise = fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({
        sessionId,
        prompt: 'Write a.txt then b.txt',
        modelId: 'anthropic/claude-opus-4-6',
        workspacePath: wsDir,
        harnessMode: 'omo-guarded',
        permissionPolicy: 'strict',
        enableApprovals: true,
      }),
    });

    let pending: { approvalId: string; toolName: string; toolCallId: string } | null = null;
    const deadline = Date.now() + 5_000;
    while (!pending && Date.now() < deadline) {
      const activeJson = (await (await fetch(`${url}/v1/runs/active?sessionId=${encodeURIComponent(sessionId)}`)).json()) as {
        runs: Array<{ pendingApproval?: { approvalId: string; toolName: string; toolCallId: string } | null }>;
      };
      pending = activeJson.runs[0]?.pendingApproval ?? null;
      if (!pending) await new Promise((r) => setTimeout(r, 25));
    }
    expect(pending).not.toBeNull();
    expect(pending!.toolName).toBe('write_file');
    expect(pending!.toolCallId).toBe('tc_w2');

    const denyRes = await fetch(`${url}/v1/approvals/${encodeURIComponent(pending!.approvalId)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approved: false, reason: 'revoked during run' }),
    });
    expect(denyRes.status).toBe(200);

    const streamRes = await streamPromise;
    expect(streamRes.status).toBe(200);
    const sseText = await streamRes.text();
    expect(sseText).toContain('"type":"approval_needed"');
    expect(sseText).toContain('"type":"run_done"');
    expect(srv.productStore.getSession(sessionId)?.allowedTools).toEqual([]);
    const { existsSync } = await import('node:fs');
    expect(existsSync(join(wsDir, 'a.txt'))).toBe(true);
    expect(existsSync(join(wsDir, 'b.txt'))).toBe(false);
  });
});

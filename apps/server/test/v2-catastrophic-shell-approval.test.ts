import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WireStreamFn, WireTurnResult } from '@osmat/protocol';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { resolveRuntimePermissionConfig } from '../src/runtime-permission-policy.js';

/**
 * Behavioral regression tests for catastrophic shell approval gating on server routes:
 * - Default `pi-sovereign` (`permissionPolicy: 'full'`) wires live approval waiter
 * - Normal shell commands run without prompting under `pi-sovereign`
 * - Catastrophic shell commands trigger live approval (approve / deny / abort cleanup)
 * - `disableApprovals: true` and `routes-m1.ts` (`/v1/runs/live`) fail closed without executing
 * Author: Tanner
 */

const tmpDirs: string[] = [];
const activeServers: OsmatServerHandle[] = [];
const JSON_HEADERS = { 'Content-Type': 'application/json' };
const EMPTY_USAGE = { inputTokens: 12, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0 };

// Harmless command that matches CATASTROPHIC_SHELL_RE without mutating the host filesystem.
const SAFE_CATASTROPHIC_PROBE_CMD = 'echo rm -rf /';

function makeTmp(prefix = 'osmat-cat-approval-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeTurn(modelId: string, toolCalls: WireTurnResult['toolCalls'], text = ''): WireTurnResult {
  return {
    ok: true,
    protocolUsed: 'anthropic-messages',
    stopReason: toolCalls.length > 0 ? 'tool_use' : 'end_turn',
    thinking: '',
    text,
    toolCalls,
    resolvedModel: modelId,
    resolvedProvider: 'anthropic',
    ttftMs: 2,
    usage: { ...EMPTY_USAGE },
  };
}

interface ParsedSseEvent {
  event: string;
  data: Record<string, unknown>;
}

function parseSseFrames(raw: string): ParsedSseEvent[] {
  const out: ParsedSseEvent[] = [];
  for (const block of raw.split(/\n\n+/)) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    let event = '';
    const dataLines: string[] = [];
    for (const line of trimmed.split('\n')) {
      if (line.startsWith('event:')) event = line.slice('event:'.length).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice('data:'.length).trim());
    }
    if (!event || dataLines.length === 0) continue;
    try {
      out.push({ event, data: JSON.parse(dataLines.join('\n')) as Record<string, unknown> });
    } catch { /* ignore partial frame */ }
  }
  return out;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()!.shutdown().catch(() => {});
  }
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('@osmat/server — catastrophic shell approval gating', () => {
  it('enables live approval waiter for default pi-sovereign (full) unless disableApprovals is true', () => {
    expect(
      resolveRuntimePermissionConfig({ requestedMode: 'pi-sovereign' }),
    ).toEqual({ permissionPolicy: 'full', enableLiveApprovals: true });

    expect(
      resolveRuntimePermissionConfig({ requestedMode: 'pi-sovereign', disableApprovals: true }),
    ).toEqual({ permissionPolicy: 'full', enableLiveApprovals: false });

    expect(
      resolveRuntimePermissionConfig({ requestedPolicy: 'full', requestedMode: 'auto' }),
    ).toEqual({ permissionPolicy: 'full', enableLiveApprovals: true });

    expect(
      resolveRuntimePermissionConfig({ requestedPolicy: 'plan', requestedMode: 'pi-sovereign' }),
    ).toEqual({ permissionPolicy: 'plan', enableLiveApprovals: false });
  });

  it('executes normal shell commands without prompts under default pi-sovereign', async () => {
    const dir = makeTmp();
    const wsDir = join(dir, 'ws');
    const dataDir = join(dir, 'data');
    mkdirSync(wsDir, { recursive: true });

    let turn = 0;
    const streamTurnOverride: WireStreamFn = async (req) => {
      turn += 1;
      if (turn === 1) {
        return makeTurn(req.model.id, [
          { id: 'tc_normal_1', name: 'exec_shell', input: { command: 'echo pi-sovereign-normal-ok' } },
        ]);
      }
      return makeTurn(req.model.id, [], 'Normal shell done.');
    };

    const srv = createOsmatServer({
      workspaceDir: wsDir,
      dataDir,
      skipAdbProbe: true,
      autoStartRunner: false,
      streamTurnOverride,
    });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const res = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        runId: 'run_pi_normal',
        sessionId: 'sess_pi_normal',
        prompt: 'Run a safe echo command',
        modelId: 'anthropic/claude-opus-4-6',
        harnessMode: 'pi-sovereign',
      }),
    });
    expect(res.status).toBe(200);
    const sse = await res.text();
    expect(sse).not.toContain('event: approval_needed');
    expect(sse).toContain('pi-sovereign-normal-ok');
    expect(sse).toContain('event: run_done');
  });

  it('prompts for catastrophic shell under default pi-sovereign and handles owner approval + duplicate 409', async () => {
    const dir = makeTmp();
    const wsDir = join(dir, 'ws');
    const dataDir = join(dir, 'data');
    mkdirSync(wsDir, { recursive: true });

    let turn = 0;
    const streamTurnOverride: WireStreamFn = async (req) => {
      turn += 1;
      if (turn === 1) {
        return makeTurn(req.model.id, [
          { id: 'tc_cat_approve', name: 'exec_shell', input: { command: SAFE_CATASTROPHIC_PROBE_CMD } },
        ]);
      }
      return makeTurn(req.model.id, [], 'Approved catastrophic probe completed.');
    };

    const srv = createOsmatServer({
      workspaceDir: wsDir,
      dataDir,
      skipAdbProbe: true,
      autoStartRunner: false,
      streamTurnOverride,
    });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const res = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        runId: 'run_pi_cat_approve',
        sessionId: 'sess_pi_cat_approve',
        prompt: 'Run catastrophic probe',
        modelId: 'anthropic/claude-opus-4-6',
        harnessMode: 'pi-sovereign',
      }),
    });
    expect(res.status).toBe(200);

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let raw = '';
    let handledApproval = false;
    let approvalId = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      raw += decoder.decode(value, { stream: true });
      if (!handledApproval) {
        const frames = parseSseFrames(raw);
        const needed = frames.find((f) => f.event === 'approval_needed');
        if (needed && typeof needed.data.approvalId === 'string') {
          handledApproval = true;
          approvalId = needed.data.approvalId;
          expect(needed.data).toMatchObject({
            toolCallId: 'tc_cat_approve',
            toolName: 'exec_shell',
            code: 'CATASTROPHIC_SHELL_COMMAND',
            risk: 'critical',
          });

          const activeRes = await fetch(`${url}/v1/runs/active?sessionId=sess_pi_cat_approve`);
          const activeJson = (await activeRes.json()) as {
            runs: Array<{ runId: string; pendingApproval?: { approvalId: string; code: string } }>;
          };
          expect(activeJson.runs[0]?.pendingApproval?.approvalId).toBe(approvalId);
          expect(activeJson.runs[0]?.pendingApproval?.code).toBe('CATASTROPHIC_SHELL_COMMAND');

          const approveRes = await fetch(`${url}/v1/approvals/${encodeURIComponent(approvalId)}`, {
            method: 'POST',
            headers: JSON_HEADERS,
            body: JSON.stringify({ approved: true }),
          });
          expect(approveRes.status).toBe(200);

          const dupRes = await fetch(`${url}/v1/approvals/${encodeURIComponent(approvalId)}`, {
            method: 'POST',
            headers: JSON_HEADERS,
            body: JSON.stringify({ approved: false }),
          });
          expect(dupRes.status).toBe(409);
        }
      }
    }
    raw += decoder.decode();
    expect(handledApproval).toBe(true);

    const frames = parseSseFrames(raw);
    const resolved = frames.filter((f) => f.event === 'approval_resolved');
    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.data).toMatchObject({
      approvalId,
      toolCallId: 'tc_cat_approve',
      approved: true,
    });
    expect(raw).toContain('event: run_done');

    const afterActive = (await (await fetch(`${url}/v1/runs/active?sessionId=sess_pi_cat_approve`)).json()) as {
      runs: Array<{ pendingApproval?: unknown }>;
    };
    expect(afterActive.runs.filter((r) => r.pendingApproval)).toHaveLength(0);
  });

  it('blocks catastrophic shell and clears pending card on owner denial under default pi-sovereign', async () => {
    const dir = makeTmp();
    const wsDir = join(dir, 'ws');
    const dataDir = join(dir, 'data');
    mkdirSync(wsDir, { recursive: true });

    let turn = 0;
    const streamTurnOverride: WireStreamFn = async (req) => {
      turn += 1;
      if (turn === 1) {
        return makeTurn(req.model.id, [
          { id: 'tc_cat_deny', name: 'exec_shell', input: { command: SAFE_CATASTROPHIC_PROBE_CMD } },
        ]);
      }
      return makeTurn(req.model.id, [], 'Denied catastrophic command.');
    };

    const srv = createOsmatServer({
      workspaceDir: wsDir,
      dataDir,
      skipAdbProbe: true,
      autoStartRunner: false,
      streamTurnOverride,
    });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const res = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        runId: 'run_pi_cat_deny',
        sessionId: 'sess_pi_cat_deny',
        prompt: 'Run catastrophic command to deny',
        modelId: 'anthropic/claude-opus-4-6',
        harnessMode: 'pi-sovereign',
      }),
    });
    expect(res.status).toBe(200);

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let raw = '';
    let denied = false;
    let approvalId = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      raw += decoder.decode(value, { stream: true });
      if (!denied) {
        const needed = parseSseFrames(raw).find((f) => f.event === 'approval_needed');
        if (needed && typeof needed.data.approvalId === 'string') {
          denied = true;
          approvalId = needed.data.approvalId;
          const denyRes = await fetch(`${url}/v1/approvals/${encodeURIComponent(approvalId)}`, {
            method: 'POST',
            headers: JSON_HEADERS,
            body: JSON.stringify({ approved: false, reason: 'Owner rejected catastrophic command' }),
          });
          expect(denyRes.status).toBe(200);
        }
      }
    }
    raw += decoder.decode();
    expect(denied).toBe(true);

    const frames = parseSseFrames(raw);
    expect(frames.filter((f) => f.event === 'approval_resolved')).toHaveLength(1);
    expect(frames.find((f) => f.event === 'approval_resolved')?.data).toMatchObject({
      approvalId,
      toolCallId: 'tc_cat_deny',
      approved: false,
    });
    expect(frames.find((f) => f.event === 'tool_end')?.data).toMatchObject({
      toolCallId: 'tc_cat_deny',
      status: 'blocked',
      isError: true,
    });
    expect(raw).toContain('[USER_DENIED_APPROVAL]');

    const afterActive = (await (await fetch(`${url}/v1/runs/active?sessionId=sess_pi_cat_deny`)).json()) as {
      runs: Array<{ pendingApproval?: unknown }>;
    };
    expect(afterActive.runs.filter((r) => r.pendingApproval)).toHaveLength(0);
  });

  it('clears pending catastrophic approval and publishes approval_resolved when run is aborted', async () => {
    const dir = makeTmp();
    const wsDir = join(dir, 'ws');
    const dataDir = join(dir, 'data');
    mkdirSync(wsDir, { recursive: true });

    let turn = 0;
    const streamTurnOverride: WireStreamFn = async (req) => {
      turn += 1;
      if (turn === 1) {
        return makeTurn(req.model.id, [
          { id: 'tc_cat_abort', name: 'exec_shell', input: { command: SAFE_CATASTROPHIC_PROBE_CMD } },
        ]);
      }
      return makeTurn(req.model.id, [], 'Should not finish.');
    };

    const srv = createOsmatServer({
      workspaceDir: wsDir,
      dataDir,
      skipAdbProbe: true,
      autoStartRunner: false,
      streamTurnOverride,
    });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const res = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        runId: 'run_pi_cat_abort',
        sessionId: 'sess_pi_cat_abort',
        prompt: 'Run catastrophic command to abort',
        modelId: 'anthropic/claude-opus-4-6',
        harnessMode: 'pi-sovereign',
      }),
    });
    expect(res.status).toBe(200);

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let raw = '';
    let aborted = false;
    let approvalId = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      raw += decoder.decode(value, { stream: true });
      if (!aborted) {
        const needed = parseSseFrames(raw).find((f) => f.event === 'approval_needed');
        if (needed && typeof needed.data.approvalId === 'string') {
          aborted = true;
          approvalId = needed.data.approvalId;
          const abortRes = await fetch(`${url}/v1/runs/run_pi_cat_abort/abort`, { method: 'POST' });
          expect(abortRes.ok).toBe(true);
        }
      }
    }
    raw += decoder.decode();
    expect(aborted).toBe(true);

    const frames = parseSseFrames(raw);
    const resolved = frames.filter((f) => f.event === 'approval_resolved');
    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.data).toMatchObject({
      approvalId,
      toolCallId: 'tc_cat_abort',
      approved: false,
    });
    expect(frames.find((f) => f.event === 'tool_end')?.data).toMatchObject({
      toolCallId: 'tc_cat_abort',
      status: 'failed',
      isError: true,
    });
    expect(frames.find((f) => f.event === 'run_error')?.data.aborted).toBe(true);

    const afterActive = (await (await fetch(`${url}/v1/runs/active?sessionId=sess_pi_cat_abort`)).json()) as {
      runs: Array<{ pendingApproval?: unknown }>;
    };
    expect(afterActive.runs.filter((r) => r.pendingApproval)).toHaveLength(0);
  });

  it('fails closed on catastrophic shell when disableApprovals is true and on M1 /v1/runs/live', async () => {
    const dir = makeTmp();
    const wsDir = join(dir, 'ws');
    const dataDir = join(dir, 'data');
    mkdirSync(wsDir, { recursive: true });

    let streamTurnCount = 0;
    let m1TurnCount = 0;
    const streamTurnOverride: WireStreamFn = async (req) => {
      if (req.messages.some((m) => typeof m.content === 'string' && m.content.includes('M1_ROUTE_PROBE'))) {
        m1TurnCount += 1;
        if (m1TurnCount === 1) {
          return makeTurn(req.model.id, [
            { id: 'tc_m1_cat', name: 'exec_shell', input: { command: SAFE_CATASTROPHIC_PROBE_CMD } },
          ]);
        }
        return makeTurn(req.model.id, [], 'M1 done.');
      }
      streamTurnCount += 1;
      if (streamTurnCount === 1) {
        return makeTurn(req.model.id, [
          { id: 'tc_disabled_cat', name: 'exec_shell', input: { command: SAFE_CATASTROPHIC_PROBE_CMD } },
          { id: 'tc_disabled_safe', name: 'exec_shell', input: { command: 'echo safe-disabled-ok' } },
        ]);
      }
      return makeTurn(req.model.id, [], 'Stream disabled approvals done.');
    };

    const srv = createOsmatServer({
      workspaceDir: wsDir,
      dataDir,
      skipAdbProbe: true,
      autoStartRunner: false,
      streamTurnOverride,
    });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // 1. /v1/runs/stream with disableApprovals: true
    const streamRes = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        runId: 'run_disabled_cat',
        sessionId: 'sess_disabled_cat',
        prompt: 'Run catastrophic and safe with disableApprovals',
        modelId: 'anthropic/claude-opus-4-6',
        harnessMode: 'pi-sovereign',
        disableApprovals: true,
      }),
    });
    expect(streamRes.status).toBe(200);
    const streamRaw = await streamRes.text();
    const streamFrames = parseSseFrames(streamRaw);
    expect(streamFrames.some((f) => f.event === 'approval_needed')).toBe(false);
    const catEnd = streamFrames.find((f) => f.event === 'tool_end' && f.data.toolCallId === 'tc_disabled_cat');
    expect(catEnd?.data).toMatchObject({ status: 'blocked', isError: true });
    const safeEnd = streamFrames.find((f) => f.event === 'tool_end' && f.data.toolCallId === 'tc_disabled_safe');
    expect(safeEnd?.data).toMatchObject({ status: 'completed', isError: false });
    expect(streamRaw).toContain('safe-disabled-ok');

    // 2. M1 POST /v1/runs/live without interactive approval callback
    const m1Res = await fetch(`${url}/v1/runs/live`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId: 'sess_m1_cat',
        prompt: 'M1_ROUTE_PROBE run catastrophic shell',
        modelId: 'anthropic/claude-opus-4-6',
        harnessMode: 'pi-sovereign',
      }),
    });
    expect(m1Res.status).toBe(200);
    const m1Json = (await m1Res.json()) as {
      ok: boolean;
      entries: Array<{ kind: string; toolCallId?: string; toolStatus?: string; content?: string }>;
    };
    expect(m1Json.ok).toBe(true);
    const m1Gate = m1Json.entries.find((e) => e.kind === 'approval_gate' && e.toolCallId === 'tc_m1_cat');
    expect(m1Gate).toMatchObject({
      kind: 'approval_gate',
      toolCallId: 'tc_m1_cat',
      toolStatus: 'blocked',
    });
  });
});

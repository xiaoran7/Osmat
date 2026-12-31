import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WireStreamFn, WireTurnResult } from '@osmat/protocol';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import {
  parseRequestedPermissionPolicy,
  resolveRuntimePermissionConfig,
} from '../src/runtime-permission-policy.js';

/**
 * Unit and route tests for server runtime `permissionPolicy: 'plan'`:
 * - Extracted `runtime-permission-policy.ts` helper accepts `'plan'` and disables live approvals
 * - `POST /v1/runs/stream` passes `permissionPolicy: 'plan'` with `enableLiveApprovals = false`
 * - Mutating tool calls return `[PLAN_MODE_READONLY]` without approval prompts or file writes
 * Author: Tanner
 */

const tmpDirs: string[] = [];
const activeServers: OsmatServerHandle[] = [];

function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'osmat-plan-policy-'));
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

describe('@osmat/server — plan permission policy', () => {
  it('parses plan policy and disables live approvals even when enableApprovals is true', () => {
    expect(parseRequestedPermissionPolicy('plan')).toBe('plan');
    expect(parseRequestedPermissionPolicy('strict')).toBe('strict');
    expect(parseRequestedPermissionPolicy('invalid')).toBeUndefined();

    expect(
      resolveRuntimePermissionConfig({
        requestedPolicy: 'plan',
        requestedMode: 'omo-guarded',
        enableApprovals: true,
      }),
    ).toEqual({ permissionPolicy: 'plan', enableLiveApprovals: false });

    expect(
      resolveRuntimePermissionConfig({
        requestedPolicy: 'strict',
        requestedMode: 'auto',
        enableApprovals: true,
      }),
    ).toEqual({ permissionPolicy: 'strict', enableLiveApprovals: true });
  });

  it('streams POST /v1/runs/stream in plan mode with live approvals disabled and hard-blocks mutating calls', async () => {
    const dir = makeTmp();
    writeFileSync(join(dir, 'notes.txt'), 'plan baseline\n', 'utf8');

    const EMPTY_USAGE = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 };
    let turn = 0;
    const seenSchemas: string[][] = [];
    const streamTurnOverride: WireStreamFn = async (params) => {
      turn += 1;
      seenSchemas.push((params.tools ?? []).map((t) => t.name));
      if (turn === 1) {
        return {
          ok: true,
          text: '',
          toolCalls: [
            { id: 'c_read', name: 'read_file', input: { path: 'notes.txt' }, inputJson: '{"path":"notes.txt"}' },
            { id: 'c_write', name: 'write_file', input: { path: 'mutated.txt', content: 'nope' }, inputJson: '{"path":"mutated.txt","content":"nope"}' },
          ],
          stopReason: 'tool_use',
          protocolUsed: 'anthropic-messages',
          resolvedModel: params.model.id,
          usage: { ...EMPTY_USAGE },
          ttftMs: 1,
          durationMs: 2,
        } satisfies WireTurnResult;
      }
      return {
        ok: true,
        text: 'Plan complete.',
        toolCalls: [],
        stopReason: 'end_turn',
        protocolUsed: 'anthropic-messages',
        resolvedModel: params.model.id,
        usage: { ...EMPTY_USAGE },
        ttftMs: 1,
        durationMs: 2,
      } satisfies WireTurnResult;
    };

    const srv = createOsmatServer({
      dataDir: dir,
      workspaceDir: dir,
      skipAdbProbe: true,
      autoStartRunner: false,
      streamTurnOverride,
    });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const res = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({
        prompt: 'Inspect notes.txt and plan changes',
        modelId: 'claude-opus-4.6',
        upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
        apiKey: 'test-key',
        workspacePath: dir,
        harnessMode: 'pi-sovereign',
        permissionPolicy: 'plan',
        enableApprovals: true,
      }),
    });
    expect(res.status).toBe(200);
    const sseText = await res.text();

    expect(seenSchemas[0]).toContain('read_file');
    expect(seenSchemas[0]).toContain('todo_write');
    expect(seenSchemas[0]).not.toContain('write_file');
    expect(seenSchemas[0]).not.toContain('exec_shell');
    expect(sseText).not.toContain('"type":"approval_required"');
    expect(sseText).toContain('[PLAN_MODE_READONLY]');
    expect(sseText).toContain('"type":"run_done"');
    expect(existsSync(join(dir, 'mutated.txt'))).toBe(false);
  });

  it('compiles POST /v1/prompt/compile in plan mode with read-only tools, <plan_mode_readonly>, and matching configurationHash', async () => {
    const dir = makeTmp();
    const EMPTY_USAGE = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 };
    const streamTurnOverride: WireStreamFn = async (params) => ({
      ok: true,
      text: 'Plan verified.',
      toolCalls: [],
      stopReason: 'end_turn',
      protocolUsed: 'anthropic-messages',
      resolvedModel: params.model.id,
      usage: { ...EMPTY_USAGE },
      ttftMs: 1,
      durationMs: 2,
    } satisfies WireTurnResult);

    const srv = createOsmatServer({
      dataDir: dir,
      workspaceDir: dir,
      skipAdbProbe: true,
      autoStartRunner: false,
      streamTurnOverride,
    });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const compilePlanRes = await fetch(`${url}/v1/prompt/compile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        modelId: 'claude-opus-4.6',
        workspacePath: dir,
        harnessMode: 'pi-sovereign',
        permissionPolicy: 'plan',
      }),
    });
    expect(compilePlanRes.status).toBe(200);
    const planPreview = (await compilePlanRes.json()) as {
      ok: boolean;
      activeToolNames: string[];
      combinedText: string;
      configurationHash?: string;
    };
    expect(planPreview.ok).toBe(true);
    expect(planPreview.activeToolNames).toContain('read_file');
    expect(planPreview.activeToolNames).toContain('todo_write');
    expect(planPreview.activeToolNames).not.toContain('write_file');
    expect(planPreview.activeToolNames).not.toContain('edit_file');
    expect(planPreview.activeToolNames).not.toContain('exec_shell');
    expect(planPreview.combinedText).toContain('<plan_mode_readonly>');

    const streamRes = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({
        prompt: 'Plan changes without editing',
        modelId: 'claude-opus-4.6',
        upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
        apiKey: 'test-key',
        workspacePath: dir,
        harnessMode: 'pi-sovereign',
        permissionPolicy: 'plan',
      }),
    });
    expect(streamRes.status).toBe(200);
    const sseText = await streamRes.text();
    const compiledLine = sseText
      .split('\n')
      .find((line) => line.startsWith('data: ') && line.includes('"type":"prompt_compiled"'));
    expect(compiledLine).toBeDefined();
    const runCompiled = JSON.parse(compiledLine!.slice('data: '.length)) as {
      prompt: { configurationHash?: string; activeToolNames: string[] };
    };
    expect(planPreview.configurationHash).toBeDefined();
    expect(planPreview.configurationHash).toBe(runCompiled.prompt.configurationHash);
    expect(planPreview.activeToolNames).toEqual(runCompiled.prompt.activeToolNames);

    // Backward-compatible default (omitting permissionPolicy) keeps mutating tools enabled
    const defaultRes = await fetch(`${url}/v1/prompt/compile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        modelId: 'claude-opus-4.6',
        workspacePath: dir,
        harnessMode: 'pi-sovereign',
      }),
    });
    expect(defaultRes.status).toBe(200);
    const defaultPreview = (await defaultRes.json()) as { activeToolNames: string[]; combinedText: string };
    expect(defaultPreview.activeToolNames).toContain('write_file');
    expect(defaultPreview.combinedText).not.toContain('<plan_mode_readonly>');
  });

  it('falls back to persisted SQLite plan and strict session permissionPolicy across server reopen', async () => {
    const dataDir = makeTmp();
    const wsDir = makeTmp();
    writeFileSync(join(wsDir, 'notes.txt'), 'reopen baseline\n', 'utf8');

    const EMPTY_USAGE = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 };
    const makeWriteAttemptStreamer = (seenSchemas: string[][]): WireStreamFn => {
      let turn = 0;
      return async (params) => {
        turn += 1;
        seenSchemas.push((params.tools ?? []).map((t) => t.name));
        if (turn === 1) {
          return {
            ok: true,
            text: '',
            toolCalls: [
              { id: 'c_read', name: 'read_file', input: { path: 'notes.txt' }, inputJson: '{"path":"notes.txt"}' },
              { id: 'c_write', name: 'write_file', input: { path: 'mutated.txt', content: 'blocked' }, inputJson: '{"path":"mutated.txt","content":"blocked"}' },
            ],
            stopReason: 'tool_use',
            protocolUsed: 'anthropic-messages',
            resolvedModel: params.model.id,
            usage: { ...EMPTY_USAGE },
            ttftMs: 1,
            durationMs: 2,
          } satisfies WireTurnResult;
        }
        return {
          ok: true,
          text: 'Done.',
          toolCalls: [],
          stopReason: 'end_turn',
          protocolUsed: 'anthropic-messages',
          resolvedModel: params.model.id,
          usage: { ...EMPTY_USAGE },
          ttftMs: 1,
          durationMs: 2,
        } satisfies WireTurnResult;
      };
    };

    // Server 1: persist a plan session and a strict session (both pi-sovereign) to SQLite
    const srv1 = createOsmatServer({
      dataDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
      autoStartRunner: false,
    });
    activeServers.push(srv1);
    const { url: url1 } = await srv1.start(0, '127.0.0.1');

    const planCreateRes = await fetch(`${url1}/v1/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Persisted Plan Session',
        workspacePath: wsDir,
        modelId: 'claude-opus-4.6',
        harnessMode: 'pi-sovereign',
        permissionPolicy: 'plan',
      }),
    });
    expect(planCreateRes.status).toBe(200);
    const { session: planSession } = (await planCreateRes.json()) as {
      session: { sessionId: string; permissionPolicy?: string };
    };
    expect(planSession.permissionPolicy).toBe('plan');

    const strictCreateRes = await fetch(`${url1}/v1/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Persisted Strict Session',
        workspacePath: wsDir,
        modelId: 'claude-opus-4.6',
        harnessMode: 'pi-sovereign',
        permissionPolicy: 'strict',
      }),
    });
    expect(strictCreateRes.status).toBe(200);
    const { session: strictSession } = (await strictCreateRes.json()) as {
      session: { sessionId: string; permissionPolicy?: string };
    };
    expect(strictSession.permissionPolicy).toBe('strict');

    await srv1.shutdown();
    activeServers.pop();

    // Server 2: reopen from SQLite and omit permissionPolicy on compile and stream
    const planSchemas: string[][] = [];
    const srv2 = createOsmatServer({
      dataDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
      autoStartRunner: false,
      streamTurnOverride: makeWriteAttemptStreamer(planSchemas),
    });
    activeServers.push(srv2);
    const { url: url2 } = await srv2.start(0, '127.0.0.1');

    const planCompileRes = await fetch(`${url2}/v1/prompt/compile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: planSession.sessionId, workspacePath: wsDir }),
    });
    expect(planCompileRes.status).toBe(200);
    const planPreview = (await planCompileRes.json()) as {
      activeToolNames: string[];
      combinedText: string;
      configurationHash?: string;
    };
    expect(planPreview.activeToolNames).toContain('read_file');
    expect(planPreview.activeToolNames).not.toContain('write_file');
    expect(planPreview.activeToolNames).not.toContain('edit_file');
    expect(planPreview.activeToolNames).not.toContain('exec_shell');
    expect(planPreview.combinedText).toContain('<plan_mode_readonly>');

    const planStreamRes = await fetch(`${url2}/v1/runs/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({
        sessionId: planSession.sessionId,
        prompt: 'Inspect notes.txt without mutating',
        upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
        apiKey: 'test-key',
        workspacePath: wsDir,
      }),
    });
    expect(planStreamRes.status).toBe(200);
    const planSse = await planStreamRes.text();
    expect(planSchemas[0]).toContain('read_file');
    expect(planSchemas[0]).not.toContain('write_file');
    expect(planSchemas[0]).not.toContain('edit_file');
    expect(planSchemas[0]).not.toContain('exec_shell');
    expect(planSse).toContain('[PLAN_MODE_READONLY]');
    expect(planSse).not.toContain('"type":"approval_needed"');
    expect(existsSync(join(wsDir, 'mutated.txt'))).toBe(false);

    // Reopen again for the strict session so turn counter resets cleanly
    await srv2.shutdown();
    activeServers.pop();

    const strictSchemas: string[][] = [];
    const srv3 = createOsmatServer({
      dataDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
      autoStartRunner: false,
      streamTurnOverride: makeWriteAttemptStreamer(strictSchemas),
    });
    activeServers.push(srv3);
    const { url: url3 } = await srv3.start(0, '127.0.0.1');

    const strictCompileRes = await fetch(`${url3}/v1/prompt/compile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: strictSession.sessionId, workspacePath: wsDir }),
    });
    expect(strictCompileRes.status).toBe(200);
    const strictPreview = (await strictCompileRes.json()) as {
      activeToolNames: string[];
      combinedText: string;
      configurationHash?: string;
    };
    expect(strictPreview.activeToolNames).toContain('write_file');
    expect(strictPreview.combinedText).not.toContain('<plan_mode_readonly>');

    const explicitStrictCompileRes = await fetch(`${url3}/v1/prompt/compile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: strictSession.sessionId,
        workspacePath: wsDir,
        permissionPolicy: 'strict',
        invalidate: true,
      }),
    });
    const explicitStrictPreview = (await explicitStrictCompileRes.json()) as { configurationHash?: string };
    expect(strictPreview.configurationHash).toBe(explicitStrictPreview.configurationHash);

    const strictStreamRes = await fetch(`${url3}/v1/runs/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({
        sessionId: strictSession.sessionId,
        prompt: 'Attempt write under persisted strict policy',
        upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
        apiKey: 'test-key',
        workspacePath: wsDir,
      }),
    });
    expect(strictStreamRes.status).toBe(200);
    const reader = strictStreamRes.body!.getReader();
    const decoder = new TextDecoder();
    let strictSse = '';
    let deniedApprovalId: string | undefined;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      strictSse += decoder.decode(value, { stream: true });
      if (!deniedApprovalId) {
        const approvalLine = strictSse
          .split('\n')
          .find((line) => line.startsWith('data: ') && line.includes('"type":"approval_needed"'));
        if (approvalLine) {
          const ev = JSON.parse(approvalLine.slice('data: '.length)) as { approvalId?: string; reason?: string };
          expect(ev.reason).toContain('Strict mode requires confirmation');
          deniedApprovalId = ev.approvalId;
          expect(deniedApprovalId).toBeTruthy();
          const denyRes = await fetch(`${url3}/v1/approvals/${encodeURIComponent(deniedApprovalId!)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ approved: false }),
          });
          expect(denyRes.status).toBe(200);
        }
      }
    }
    expect(deniedApprovalId).toBeTruthy();
    expect(strictSchemas[0]).toContain('write_file');
    expect(strictSse).toContain('"type":"approval_needed"');
    expect(strictSse).toContain('"type":"run_done"');
    expect(existsSync(join(wsDir, 'mutated.txt'))).toBe(false);
  });

  it('persists explicit stream permissionPolicy, respects override precedence with persistModel: false, and clears fallback via PATCH null', async () => {
    const dir = makeTmp();
    const EMPTY_USAGE = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 };
    const seenSchemas: string[][] = [];
    const streamTurnOverride: WireStreamFn = async (params) => {
      seenSchemas.push((params.tools ?? []).map((t) => t.name));
      return {
        ok: true,
        text: 'OK',
        toolCalls: [],
        stopReason: 'end_turn',
        protocolUsed: 'anthropic-messages',
        resolvedModel: params.model.id,
        usage: { ...EMPTY_USAGE },
        ttftMs: 1,
        durationMs: 2,
      } satisfies WireTurnResult;
    };

    const srv = createOsmatServer({
      dataDir: dir,
      workspaceDir: dir,
      skipAdbProbe: true,
      autoStartRunner: false,
      streamTurnOverride,
    });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // 1. Stream session creation persists explicit permissionPolicy: 'plan'
    const createStreamRes = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({
        prompt: 'Start plan session via stream',
        modelId: 'claude-opus-4.6',
        upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
        apiKey: 'test-key',
        workspacePath: dir,
        harnessMode: 'pi-sovereign',
        permissionPolicy: 'plan',
      }),
    });
    expect(createStreamRes.status).toBe(200);
    const sessionId = createStreamRes.headers.get('x-osmat-session-id');
    expect(sessionId).toBeTruthy();
    await createStreamRes.text();
    expect(seenSchemas.at(-1)).not.toContain('write_file');

    const getAfterCreate = await fetch(`${url}/v1/sessions/${encodeURIComponent(sessionId!)}`);
    const createdData = (await getAfterCreate.json()) as { session: { permissionPolicy?: string } };
    expect(createdData.session.permissionPolicy).toBe('plan');

    // 2. Explicit request override with persistModel: false applies to that run without overwriting persisted policy
    const overrideStreamRes = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({
        sessionId,
        prompt: 'One-off full override',
        upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
        apiKey: 'test-key',
        workspacePath: dir,
        permissionPolicy: 'full',
        persistModel: false,
      }),
    });
    expect(overrideStreamRes.status).toBe(200);
    await overrideStreamRes.text();
    expect(seenSchemas.at(-1)).toContain('write_file');

    const getAfterOverride = await fetch(`${url}/v1/sessions/${encodeURIComponent(sessionId!)}`);
    const afterOverrideData = (await getAfterOverride.json()) as { session: { permissionPolicy?: string } };
    expect(afterOverrideData.session.permissionPolicy).toBe('plan');

    // Subsequent omitted permissionPolicy still falls back to persisted 'plan'
    const compileAfterOverride = await fetch(`${url}/v1/prompt/compile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, workspacePath: dir }),
    });
    const previewAfterOverride = (await compileAfterOverride.json()) as { activeToolNames: string[] };
    expect(previewAfterOverride.activeToolNames).not.toContain('write_file');

    // 3. PATCH /v1/sessions/:id with permissionPolicy: null clears persisted fallback
    const patchRes = await fetch(`${url}/v1/sessions/${encodeURIComponent(sessionId!)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ permissionPolicy: null }),
    });
    expect(patchRes.status).toBe(200);
    const patchedData = (await patchRes.json()) as { session: { permissionPolicy?: string } };
    expect(patchedData.session.permissionPolicy).toBeUndefined();

    const compileAfterClear = await fetch(`${url}/v1/prompt/compile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, workspacePath: dir }),
    });
    const previewAfterClear = (await compileAfterClear.json()) as { activeToolNames: string[]; combinedText: string };
    expect(previewAfterClear.activeToolNames).toContain('write_file');
    expect(previewAfterClear.combinedText).not.toContain('<plan_mode_readonly>');

    const streamAfterClear = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({
        sessionId,
        prompt: 'Run after clearing permissionPolicy',
        upstreamBaseUrl: 'http://127.0.0.1:3425/v1',
        apiKey: 'test-key',
        workspacePath: dir,
      }),
    });
    expect(streamAfterClear.status).toBe(200);
    await streamAfterClear.text();
    expect(seenSchemas.at(-1)).toContain('write_file');
  });
});

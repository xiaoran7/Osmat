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
});

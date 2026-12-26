import { mkdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PersistentChatSession, WireStreamFn } from '@osmat/protocol';
import { OsmatAcpServer, createOsmatServer, type OsmatServerHandle } from '../src/index.js';

/**
 * End-to-end regression tests for aborted tool call settlement across:
 * 1. Native HTTP `/v1/runs/stream` (`strict` mode) + `/v1/runs/:id/abort` + `/v1/runs/:id/events?after=0` replay + session history
 * 2. ACP JSON-RPC `session/prompt` + `session/cancel` during `delegate_subagent`
 * Author: Tanner
 */

interface ParsedSseEvent {
  id?: string;
  event: string;
  data: Record<string, unknown>;
}

function parseSseFrames(raw: string): ParsedSseEvent[] {
  const out: ParsedSseEvent[] = [];
  for (const block of raw.split(/\r?\n\r?\n/)) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    let id: string | undefined;
    let event = '';
    const dataLines: string[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith('id:')) id = line.slice(3).trim();
      else if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (!event || dataLines.length === 0) continue;
    try {
      out.push({ id, event, data: JSON.parse(dataLines.join('\n')) as Record<string, unknown> });
    } catch {
      // Ignore non-JSON comments/heartbeats
    }
  }
  return out;
}

describe('@osmat/server aborted tool call settlement', () => {
  const activeServers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (activeServers.length > 0) await activeServers.pop()!.shutdown();
    while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  async function makeTmp(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'osmat-abort-settle-'));
    tempDirs.push(dir);
    return dir;
  }

  it('settles tool_start with tool_end before run_error on HTTP approval abort, replay, and persisted history', async () => {
    const dir = await makeTmp();
    const wsDir = join(dir, 'ws');
    const dataDir = join(dir, 'data');
    mkdirSync(wsDir, { recursive: true });

    const streamTurnOverride: WireStreamFn = async (req) => ({
      ok: true,
      protocolUsed: 'anthropic-messages',
      stopReason: 'tool_use',
      thinking: '',
      text: '',
      toolCalls: [
        {
          id: 'tc_http_approval_1',
          name: 'exec_shell',
          input: { command: 'echo hello' },
          inputJson: JSON.stringify({ command: 'echo hello' }),
        },
      ],
      resolvedModel: req.model.id,
      resolvedProvider: 'anthropic',
      ttftMs: 2,
      usage: { inputTokens: 16, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });

    const srv = createOsmatServer({
      port: 0,
      workspaceDir: wsDir,
      dataDir,
      skipAdbProbe: true,
      autoStartRunner: false,
      streamTurnOverride,
    });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const sessionId = 'sess-http-approval-abort';
    srv.productStore.createSession({
      sessionId,
      title: 'HTTP Approval Abort',
      modelId: 'anthropic/claude-opus-4-6',
      harnessMode: 'omo-guarded',
    });

    const res = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        prompt: 'Run echo hello',
        modelId: 'anthropic/claude-opus-4-6',
        harnessMode: 'omo-guarded',
        permissionPolicy: 'strict',
      }),
    });
    expect(res.ok).toBe(true);
    expect(res.body).not.toBeNull();

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let liveRaw = '';
    let runId = '';
    let abortSent = false;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      liveRaw += decoder.decode(value, { stream: true });
      if (!abortSent) {
        const frames = parseSseFrames(liveRaw);
        const startFrame = frames.find((f) => f.event === 'run_start');
        if (startFrame && typeof startFrame.data.runId === 'string') runId = startFrame.data.runId;
        const approvalFrame = frames.find((f) => f.event === 'approval_needed');
        if (approvalFrame && runId) {
          abortSent = true;
          const abortRes = await fetch(`${url}/v1/runs/${encodeURIComponent(runId)}/abort`, { method: 'POST' });
          expect(abortRes.ok).toBe(true);
        }
      }
    }
    liveRaw += decoder.decode();
    expect(abortSent).toBe(true);
    expect(runId).toBeTruthy();

    const assertSettledStream = (frames: ParsedSseEvent[]) => {
      const starts = frames.filter((f) => f.event === 'tool_start');
      const ends = frames.filter((f) => f.event === 'tool_end');
      const errors = frames.filter((f) => f.event === 'run_error');
      expect(starts).toHaveLength(1);
      expect(ends).toHaveLength(1);
      expect(errors).toHaveLength(1);
      expect(ends[0]!.data).toMatchObject({
        toolCallId: 'tc_http_approval_1',
        toolName: 'exec_shell',
        status: 'failed',
        isError: true,
      });
      expect(errors[0]!.data.aborted).toBe(true);
      const endIdx = frames.findIndex((f) => f.event === 'tool_end');
      const errIdx = frames.findIndex((f) => f.event === 'run_error');
      expect(endIdx).toBeGreaterThan(-1);
      expect(endIdx).toBeLessThan(errIdx);
    };

    assertSettledStream(parseSseFrames(liveRaw));

    const replayRes = await fetch(`${url}/v1/runs/${encodeURIComponent(runId)}/events?after=0`);
    expect(replayRes.ok).toBe(true);
    const replayRaw = await replayRes.text();
    assertSettledStream(parseSseFrames(replayRaw));

    const sessRes = await fetch(`${url}/v1/sessions/${encodeURIComponent(sessionId)}`);
    expect(sessRes.ok).toBe(true);
    const persisted = (await sessRes.json()) as { session: PersistentChatSession };
    expect(
      persisted.session.entries.some(
        (e) => e.kind === 'tool_result' && e.toolCallId === 'tc_http_approval_1' && e.toolStatus === 'failed' && e.isError === true,
      ),
    ).toBe(true);
  });

  it('closes ACP tool_call with failed tool_call_update before stopReason cancelled during delegate_subagent', async () => {
    const dir = await makeTmp();
    let sessionId = '';
    let turnCall = 0;

    let acp!: OsmatAcpServer;
    acp = new OsmatAcpServer(undefined, {
      apiBaseUrl: 'http://127.0.0.1:3425',
      streamTurn: async (req) => {
        turnCall += 1;
        if (turnCall === 1) {
          return {
            ok: true,
            protocolUsed: 'anthropic-messages',
            stopReason: 'tool_use',
            thinking: '',
            text: '',
            toolCalls: [
              {
                id: 'tc_acp_sub_1',
                name: 'delegate_subagent',
                input: { role: 'Analyst', task: 'Analyze workspace slowly', readonly: true },
                inputJson: JSON.stringify({ role: 'Analyst', task: 'Analyze workspace slowly', readonly: true }),
              },
            ],
            resolvedModel: req.model.id,
            resolvedProvider: 'anthropic',
            ttftMs: 2,
            usage: { inputTokens: 18, outputTokens: 9, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        }
        // Trigger ACP session/cancel while delegate_subagent is executing.
        await acp.handleRpcLine(
          JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'session/cancel', params: { sessionId } }),
        );
        return {
          ok: false,
          protocolUsed: 'anthropic-messages',
          stopReason: 'error',
          thinking: '',
          text: '',
          toolCalls: [],
          resolvedModel: req.model.id,
          resolvedProvider: 'anthropic',
          ttftMs: 1,
          usage: { inputTokens: 8, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
          errorMessage: 'cancelled',
        };
      },
    });

    const newLines = await acp.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: dir, model: 'anthropic/claude-opus-4-6' } }),
    );
    const newMsg = JSON.parse(newLines[0]!) as { result: { sessionId: string } };
    sessionId = newMsg.result.sessionId;

    const promptLines = await acp.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId, prompt: 'Run delegated analysis' } }),
    );
    const frames = promptLines.map((line) => JSON.parse(line) as Record<string, unknown>);

    const updates = frames
      .filter((f) => f.method === 'session/update')
      .map((f) => (f.params as { update: Record<string, unknown> }).update);

    const toolCallIdx = updates.findIndex(
      (u) => u.sessionUpdate === 'tool_call' && u.toolCallId === 'tc_acp_sub_1' && u.status === 'in_progress',
    );
    const toolUpdateIdx = updates.findIndex(
      (u) => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'tc_acp_sub_1' && u.status === 'failed',
    );
    expect(toolCallIdx).toBeGreaterThan(-1);
    expect(toolUpdateIdx).toBeGreaterThan(toolCallIdx);

    const finalRpc = frames.at(-1);
    expect(finalRpc?.result).toMatchObject({ stopReason: 'cancelled', sessionId });
  });
});

/**
 * Reverse Contract Verification: Osmat ACP Server -> `@xiaoran7/agenthub-remote-core/acp`.
 * Ensures Osmat's ACP manifest and JSON-RPC 2.0 responses stay 100% compatible with
 * the official AgentHub Runner ACP Schema v1 specification.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import {
  ACP_SCHEMA_VERSION,
  validateAcpJsonRpcResponse,
  validateAcpPluginManifest,
  validateAcpSessionUpdateNotification,
} from '@xiaoran7/agenthub-remote-core/acp';
import { getUnconnectedAgentHubFleet } from '@osmat/plugins';
import { prepareCheckpoint } from '../../../packages/harness/src/agent-context.js';
import { OsmatAcpServer } from '../src/acp-server.js';

describe('Osmat ACP reverse contract against @xiaoran7/agenthub-remote-core/acp', () => {
  it('validates Osmat ACP plugin manifest against Schema v1', () => {
    const { acpManifestJson } = getUnconnectedAgentHubFleet();
    expect(acpManifestJson.schema_version).toBe(ACP_SCHEMA_VERSION);
    const result = validateAcpPluginManifest(acpManifestJson);
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('validates OsmatAcpServer JSON-RPC 2.0 responses and streaming session/update notifications', async () => {
    const server = new OsmatAcpServer(undefined, {
      streamTurn: async (req) => {
        req.onEvent?.({ type: 'text_delta', delta: 'ACP reverse contract OK' });
        return {
          ok: true,
          protocol: 'openai-chat',
          text: 'ACP reverse contract OK',
          thinking: '',
          toolCalls: [],
          finishReason: 'stop',
          usage: { inputTokens: 12, outputTokens: 6, totalTokens: 18 },
        };
      },
    });

    const initLines = await server.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    );
    expect(initLines).toHaveLength(1);
    expect(validateAcpJsonRpcResponse(JSON.parse(initLines[0]!)).ok).toBe(true);

    const newLines = await server.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '.' } }),
    );
    const newParsed = JSON.parse(newLines[0]!) as { result?: { sessionId?: string } };
    expect(validateAcpJsonRpcResponse(newParsed).ok).toBe(true);
    const sessionId = newParsed.result?.sessionId;
    expect(typeof sessionId).toBe('string');

    const promptLines = await server.handleRpcLine(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'session/prompt',
        params: { sessionId, prompt: 'ping' },
      }),
    );
    const notifications = promptLines
      .map((ln) => JSON.parse(ln) as Record<string, unknown>)
      .filter((msg) => msg.method === 'session/update');
    const responses = promptLines
      .map((ln) => JSON.parse(ln) as Record<string, unknown>)
      .filter((msg) => msg.id === 3);

    expect(notifications.length).toBeGreaterThan(0);
    for (const notif of notifications) {
      const check = validateAcpSessionUpdateNotification(notif);
      expect(check.errors).toEqual([]);
      expect(check.ok).toBe(true);
    }
    expect(responses).toHaveLength(1);
    expect(validateAcpJsonRpcResponse(responses[0]).ok).toBe(true);

    const discoverLines = await server.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'agenthub/discover', params: {} }),
    );
    expect(validateAcpJsonRpcResponse(JSON.parse(discoverLines[0]!)).ok).toBe(true);
  });

  it('merges pc_control compaction cursors monotonically, preserves unresolved commandId, and tolerates legacy entries', () => {
    const mkEntry = (id: string, parentId: string | null, data: Record<string, unknown>) => ({
      id,
      parentId,
      kind: 'tool_result' as const,
      toolName: 'pc_control',
      content: JSON.stringify({ ok: true, data }),
      timestampMs: 1,
    });
    const baseEntries = [
      { id: 'u1', parentId: null, kind: 'user' as const, content: 'delegate', timestampMs: 1 },
      mkEntry('t1', 'u1', { runnerId: 'pc-1', hubSessionId: 'hub-1', commandId: 'cmd-1', cursor: 10, status: 'queued' }),
      // Legacy persisted read_session entry without runnerId/hubSessionId must be ignored safely
      mkEntry('t2', 't1', { cursor: 14, state: 'running', replies: [] }),
      // Enriched read_session omitting commandId preserves unresolved cmd-1 and advances cursor to 18
      mkEntry('t3', 't2', { runnerId: 'pc-1', hubSessionId: 'hub-1', cursor: 18, state: 'running' }),
      // Out-of-order lower cursor cannot regress max(cursor) below 18
      mkEntry('t4', 't3', { runnerId: 'pc-1', hubSessionId: 'hub-1', cursor: 12, state: 'running' }),
      { id: 'u2', parentId: 't4', kind: 'user' as const, content: 'continue', timestampMs: 2 },
    ];
    const cpUnresolved = prepareCheckpoint({
      request: { trigger: 'manual', summary: 'compact', goal: 'delegate', keepRecentTurns: 1 },
      entries: baseEntries,
      leaf: 'u2',
      messages: [],
      system: [],
      protocol: 'openai-chat',
      currentPromptId: 'u2',
      currentPrompt: 'continue',
      readFiles: new Set(),
      modifiedFiles: [],
      todos: [],
      constraints: [],
    });
    expect(cpUnresolved.summary).toContain('"runnerId":"pc-1","hubSessionId":"hub-1","commandId":"cmd-1","after":18,"status":"queued","state":"running"');

    // Once resolved status arrives and a subsequent read_session omits commandId, commandId is cleared
    const resolvedEntries = [
      ...baseEntries,
      mkEntry('t5', 'u2', { runnerId: 'pc-1', hubSessionId: 'hub-1', commandId: 'cmd-1', cursor: 20, status: 'accepted' }),
      mkEntry('t6', 't5', { runnerId: 'pc-1', hubSessionId: 'hub-1', cursor: 25, state: 'idle' }),
      mkEntry('t7', 't6', { runnerId: 'pc-2', hubSessionId: 'hub-local', commandId: 'cmd-loc', cursor: 7, status: 'accepted', local: true }),
      { id: 'u3', parentId: 't7', kind: 'user' as const, content: 'done', timestampMs: 3 },
    ];
    const cpResolved = prepareCheckpoint({
      request: { trigger: 'manual', summary: 'compact', goal: 'delegate', keepRecentTurns: 1 },
      entries: resolvedEntries,
      leaf: 'u3',
      messages: [],
      system: [],
      protocol: 'openai-chat',
      currentPromptId: 'u3',
      currentPrompt: 'done',
      readFiles: new Set(),
      modifiedFiles: [],
      todos: [],
      constraints: [],
    });
    expect(cpResolved.summary).toContain('"runnerId":"pc-1","hubSessionId":"hub-1","after":25,"state":"idle"');
    expect(cpResolved.summary).not.toContain('"commandId":"cmd-1"');
    expect(cpResolved.summary).toContain('"runnerId":"pc-2","hubSessionId":"hub-local","after":7,"status":"accepted"');
    expect(cpResolved.summary).not.toContain('"commandId":"cmd-loc"');
  });
});

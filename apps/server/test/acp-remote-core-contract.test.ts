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
import { pcSessionNotes } from '@osmat/harness';
import { getUnconnectedAgentHubFleet } from '@osmat/plugins';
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

  it('scopes pcSessionNotes to active account while preserving legacy unscoped notes', () => {
    const now = '2026-12-22T09:00:00Z';
    const branch = [
      {
        id: 'e-legacy',
        kind: 'tool_result' as const,
        toolName: 'pc_control',
        createdAt: now,
        content: JSON.stringify({ data: { runnerId: 'pc-legacy', hubSessionId: 'hub-legacy', cursor: 3, state: 'idle' } }),
      },
      {
        id: 'e-acct-a',
        kind: 'tool_result' as const,
        toolName: 'pc_control',
        createdAt: now,
        content: JSON.stringify({ data: { runnerId: 'pc-a', hubSessionId: 'hub-a', cursor: 5, state: 'idle', accountScope: 'usr-a' } }),
      },
      {
        id: 'e-acct-b',
        kind: 'tool_result' as const,
        toolName: 'pc_control',
        createdAt: now,
        content: JSON.stringify({ data: { runnerId: 'pc-b', hubSessionId: 'hub-b', cursor: 9, state: 'idle', accountScope: 'usr-b' } }),
      },
    ];

    const notesForB = pcSessionNotes(branch, 'usr-b');
    expect(notesForB.some((n) => n.includes('hub-b'))).toBe(true);
    expect(notesForB.some((n) => n.includes('hub-a'))).toBe(false);
    expect(notesForB.some((n) => n.includes('hub-legacy'))).toBe(true);

    const notesUnscoped = pcSessionNotes(branch);
    expect(notesUnscoped).toHaveLength(3);
  });
});

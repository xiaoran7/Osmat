/**
 * Regression tests for canonical server entry IDs and `tokenEstimate` propagation
 * on `run_start`, `tool_start`, and `tool_end` SSE events in `runAdaptiveAgentLoop`.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import type {
  ModelDescriptor,
  OsmatDiyProfile,
  RunStreamSseEvent,
  WireStreamFn,
  WireTurnResult,
  WorkspaceOperations,
} from '@osmat/protocol';
import {
  analyzeTaskPrompt,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
} from '../src/index.js';

const MODEL: ModelDescriptor = {
  id: 'anthropic/claude-opus-4-6',
  displayName: 'Claude Opus 4.6',
  provider: 'anthropic',
  tier: 'frontier',
  tierScore: 98,
  tierReasons: ['frontier'],
  contextWindow: 200_000,
  maxOutputTokens: 16_384,
  reasoning: true,
  supportedEfforts: ['low', 'medium', 'high'],
  preferredWireApi: 'anthropic-messages',
  modalities: { input: ['text', 'image'], output: ['text'] },
};

function makeDiy(): OsmatDiyProfile {
  return {
    profileName: 'Test',
    selfHostedSiteUrl: 'https://osmat.example.test',
    defaultExecutionPlane: 'hybrid-auto',
    defaultHarnessMode: 'auto',
    liveApiEndpoint: 'https://api.example.test',
    liveApiKey: 'test-key',
    compactionThresholdPct: 78,
    enableModelSelfCompaction: true,
    enableHashlineOnWeakModels: true,
    customSystemPreamble: '',
    tierOverrides: {},
    forcedGuards: [],
    enabledPlugins: [],
  };
}

function makeWorkspace(files: Record<string, string>): WorkspaceOperations {
  const store = new Map<string, string>(Object.entries(files));
  return {
    rootDir: '/mem-workspace',
    async listFiles() {
      return Array.from(store.entries()).map(([path, text]) => ({ path, sizeBytes: text.length }));
    },
    async readFile(req) {
      const content = store.get(req.path);
      if (content === undefined) {
        return { ok: false, path: req.path, content: '', totalLines: 0, truncated: false, notFound: true, error: 'not found' };
      }
      return { ok: true, path: req.path, content, totalLines: content.split('\n').length, truncated: false };
    },
    async writeFile(req) {
      store.set(req.path, req.content);
      return { ok: true, path: req.path, bytesWritten: req.content.length };
    },
    async editFile() {
      return { ok: false, path: '', replacements: 0, error: 'unused' };
    },
    async deleteFile(path) {
      return store.delete(path);
    },
    async grepSearch() {
      return { ok: true, matches: [], truncated: false };
    },
    async globFiles() {
      return { ok: true, paths: Array.from(store.keys()), truncated: false };
    },
  };
}

describe('runAdaptiveAgentLoop canonical SSE entry IDs and tokenEstimate', () => {
  it('emits canonical userEntryId, tool entryId, and full-output tokenEstimate matching persisted SessionTreeEntry records', async () => {
    const bigLog = 'A'.repeat(32_000);
    const workspace = makeWorkspace({ 'logs/big.txt': bigLog });
    const diy = makeDiy();
    const prompt = 'Read logs/big.txt and search for a deferred tool.';
    const decision = routeTaskAndModel(MODEL, analyzeTaskPrompt(prompt, 'desktop'), diy, 'pi-sovereign');

    let turn = 0;
    const streamTurn: WireStreamFn = async (): Promise<WireTurnResult> => {
      turn += 1;
      if (turn === 1) {
        return {
          ok: true,
          protocolUsed: 'anthropic-messages',
          resolvedModel: MODEL.id,
          resolvedProvider: MODEL.provider,
          text: 'Inspecting log and searching tools.',
          toolCalls: [
            { id: 'call_read_big', name: 'read_file', input: { path: 'logs/big.txt' } },
            { id: 'call_search_1', name: 'tool_search', input: { query: 'checkpoint' } },
          ],
          usage: { inputTokens: 1200, outputTokens: 80, cacheReadTokens: 0, cacheWriteTokens: 0 },
          ttftMs: 5,
        };
      }
      return {
        ok: true,
        protocolUsed: 'anthropic-messages',
        resolvedModel: MODEL.id,
        resolvedProvider: MODEL.provider,
        text: 'Done inspecting.',
        toolCalls: [],
        usage: { inputTokens: 9400, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0 },
        ttftMs: 5,
      };
    };

    const events: RunStreamSseEvent[] = [];
    const result = await runAdaptiveAgentLoop({
      runId: 'run_c1_test',
      sessionId: 'sess-c1',
      prompt,
      model: MODEL,
      decision,
      diy,
      endpointBase: 'https://api.example.test',
      apiKey: 'test-key',
      streamTurn,
      workspace,
      onLoopEvent: (ev) => events.push(ev),
    });

    expect(result.ok).toBe(true);

    const runStart = events.find((e): e is Extract<RunStreamSseEvent, { type: 'run_start' }> => e.type === 'run_start');
    const persistedUser = result.entries.find((e) => e.kind === 'user');
    expect(runStart?.userEntryId).toBeTruthy();
    expect(runStart?.userEntryId).toBe(persistedUser?.id);

    const readStart = events.find(
      (e): e is Extract<RunStreamSseEvent, { type: 'tool_start' }> => e.type === 'tool_start' && e.toolCallId === 'call_read_big',
    );
    const readEnd = events.find(
      (e): e is Extract<RunStreamSseEvent, { type: 'tool_end' }> => e.type === 'tool_end' && e.toolCallId === 'call_read_big',
    );
    const persistedReadCall = result.entries.find((e) => e.kind === 'tool_call' && e.toolCallId === 'call_read_big');
    const persistedReadResult = result.entries.find((e) => e.kind === 'tool_result' && e.toolCallId === 'call_read_big');

    expect(readStart?.entryId).toBe(persistedReadCall?.id);
    expect(readEnd?.entryId).toBe(persistedReadResult?.id);
    expect(readEnd?.outputPreview.length).toBeLessThanOrEqual(600);
    expect(readEnd?.tokenEstimate).toBe(persistedReadResult?.tokenEstimate);
    expect(readEnd?.tokenEstimate).toBeGreaterThan(7000);

    // Even when tool_search appends a system_delta between tool_start and emitToolExchange,
    // the pre-allocated tool_start.entryId still matches the persisted tool_call entry ID.
    const searchStart = events.find(
      (e): e is Extract<RunStreamSseEvent, { type: 'tool_start' }> => e.type === 'tool_start' && e.toolCallId === 'call_search_1',
    );
    const searchEnd = events.find(
      (e): e is Extract<RunStreamSseEvent, { type: 'tool_end' }> => e.type === 'tool_end' && e.toolCallId === 'call_search_1',
    );
    const persistedSearchCall = result.entries.find((e) => e.kind === 'tool_call' && e.toolCallId === 'call_search_1');
    const persistedSearchResult = result.entries.find((e) => e.kind === 'tool_result' && e.toolCallId === 'call_search_1');

    expect(searchStart?.entryId).toBe(persistedSearchCall?.id);
    expect(searchEnd?.entryId).toBe(persistedSearchResult?.id);
    expect(searchEnd?.tokenEstimate).toBe(persistedSearchResult?.tokenEstimate);
  });
});

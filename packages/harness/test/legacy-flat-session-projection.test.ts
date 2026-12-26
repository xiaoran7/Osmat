/**
 * Regressions for unified session projection in @osmat/harness:
 * - `sessionBranch` delegates to `projectActiveBranchEntries` from `@osmat/protocol`
 * - Continuing a legacy flat session preserves all prior flat entries, restores
 *   earlier `tool_search` discoveries (`grep_search`), and keeps `recallSession` working.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import {
  projectActiveBranchEntries,
  type ModelDescriptor,
  type OsmatDiyProfile,
  type SessionTreeEntry,
  type WireTurnRequest,
  type WireTurnResult,
  type WorkspaceOperations,
} from '@osmat/protocol';
import {
  DeclarativeMemoryStore,
  SessionPromptCache,
  analyzeTaskPrompt,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
  sessionBranch,
} from '../src/index.js';
import { recallSession } from '../src/agent-context.js';

const NOW = '2026-12-25T00:00:00.000Z';

const FRONTIER_MODEL: ModelDescriptor = {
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

const DIY: OsmatDiyProfile = {
  profileName: 'LegacyFlatProjection',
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

function makeWorkspace(): WorkspaceOperations {
  return {
    rootDir: '/tmp/ws',
    async listFiles() { return ['README.md']; },
    async readFile() { return 'hello'; },
    async writeFile() { /* noop */ },
    async exists() { return true; },
    async runCommand() { return { exitCode: 0, stdout: '', stderr: '' }; },
  };
}

function makeLegacyFlatEntries(): SessionTreeEntry[] {
  return [
    {
      id: 'f1',
      parentId: null,
      timestamp: NOW,
      kind: 'user',
      harnessMode: 'pi-sovereign',
      content: 'Remember secret code ALPHA-42 and search for grep_search tool.',
    },
    {
      id: 'f2',
      parentId: null,
      timestamp: NOW,
      kind: 'tool_call',
      harnessMode: 'pi-sovereign',
      toolCallId: 'tc_search_1',
      toolName: 'tool_search',
      toolInput: { query: 'grep_search' },
      toolStatus: 'completed',
    },
    {
      id: 'f3',
      parentId: null,
      timestamp: NOW,
      kind: 'tool_result',
      harnessMode: 'pi-sovereign',
      toolCallId: 'tc_search_1',
      toolName: 'tool_search',
      toolStatus: 'completed',
      content: JSON.stringify({ ok: true, activated: [{ name: 'grep_search' }] }),
    },
    {
      id: 'f4',
      parentId: null,
      timestamp: NOW,
      kind: 'user',
      harnessMode: 'pi-sovereign',
      content: 'Confirm you have ALPHA-42.',
    },
    {
      id: 'f5',
      parentId: null,
      timestamp: NOW,
      kind: 'assistant',
      harnessMode: 'pi-sovereign',
      content: 'Confirmed, I have ALPHA-42 and grep_search activated.',
    },
  ];
}

describe('Harness unified session projection on legacy flat sessions', () => {
  it('delegates sessionBranch to projectActiveBranchEntries for flat, continued-flat, null, and missing leaves', () => {
    const flat = makeLegacyFlatEntries();
    expect(sessionBranch(flat, 'f5').map((e) => e.id)).toEqual(['f1', 'f2', 'f3', 'f4', 'f5']);
    expect(sessionBranch(flat, 'f5')).toEqual(projectActiveBranchEntries(flat, 'f5'));
    expect(sessionBranch(flat, 'f4').map((e) => e.id)).toEqual(['f1', 'f2', 'f3', 'f4']);
    expect(sessionBranch(flat, 'f4')).toEqual(projectActiveBranchEntries(flat, 'f4'));
    expect(sessionBranch(flat, null)).toEqual([]);
    expect(sessionBranch(flat, 'missing-leaf')).toEqual([]);

    const continued: SessionTreeEntry[] = [
      ...flat,
      { id: 'u3', parentId: 'f5', timestamp: NOW, kind: 'user', harnessMode: 'pi-sovereign', content: 'Turn 3' },
      { id: 'a3', parentId: 'u3', timestamp: NOW, kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Reply 3' },
    ];
    expect(sessionBranch(continued, 'a3').map((e) => e.id)).toEqual(['f1', 'f2', 'f3', 'f4', 'f5', 'u3', 'a3']);
    expect(sessionBranch(continued, 'a3')).toEqual(projectActiveBranchEntries(continued, 'a3'));
  });

  it('finds earlier legacy flat messages via recallSession', () => {
    const flat = makeLegacyFlatEntries();
    const hits = recallSession(flat, 'f5', 'ALPHA-42');
    expect(hits.map((h) => h.id)).toEqual(['f5', 'f4', 'f1']);
  });

  it('sends prior flat messages and restores prior tool_search discoveries when continuing a legacy flat session', async () => {
    const flat = makeLegacyFlatEntries();
    const capturedRequests: WireTurnRequest[] = [];
    const wireStream = async (req: WireTurnRequest): Promise<WireTurnResult> => {
      capturedRequests.push(req);
      return {
        ok: true,
        protocolUsed: 'anthropic-messages',
        resolvedModel: req.model.id,
        resolvedProvider: req.model.provider,
        ttftMs: 2,
        thinking: '',
        text: 'Recalled ALPHA-42 with grep_search available.',
        toolCalls: [],
        usage: { inputTokens: 150, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };

    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('Continue legacy flat task'), DIY, 'pi-sovereign');
    const result = await runAdaptiveAgentLoop({
      sessionId: 'sess_legacy_flat_loop',
      endpointBase: DIY.liveApiEndpoint,
      apiKey: DIY.liveApiKey,
      prompt: 'What was the secret code from Turn 1?',
      model: FRONTIER_MODEL,
      decision,
      diy: DIY,
      workspace: makeWorkspace(),
      memory: new DeclarativeMemoryStore(),
      promptCache: new SessionPromptCache(),
      priorEntries: flat,
      streamTurn: wireStream,
    });

    expect(result.error).toBeUndefined();
    expect(capturedRequests).toHaveLength(1);
    const req = capturedRequests[0]!;
    const allMessageText = req.messages
      .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
      .join('\n');
    expect(allMessageText).toContain('ALPHA-42');
    expect(req.tools.some((t) => t.name === 'grep_search')).toBe(true);
    expect(sessionBranch(result.entries, result.activeLeafId).map((e) => e.id).slice(0, 5)).toEqual([
      'f1', 'f2', 'f3', 'f4', 'f5',
    ]);
  });
});

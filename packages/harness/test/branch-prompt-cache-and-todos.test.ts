import { describe, expect, it } from 'vitest';
import {
  deriveBranchPromptKey,
  resolveBranchTodos,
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
  previewSessionPrompt,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
} from '../src/index.js';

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
  profileName: 'BranchIsolation',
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

function makeDecision() {
  return routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('Inspect workspace'), DIY, 'pi-sovereign');
}

function makeWorkspace(initial: Record<string, string> = { 'README.md': 'hello' }): WorkspaceOperations {
  const files = new Map<string, string>(Object.entries(initial));
  return {
    rootDir: '/tmp/ws',
    async listFiles() { return [...files.keys()]; },
    async readFile(path) {
      const content = files.get(path);
      if (content === undefined) throw new Error(`ENOENT: ${path}`);
      return content;
    },
    async writeFile(path, content) { files.set(path, content); },
    async exists(path) { return files.has(path); },
    async runCommand() { return { exitCode: 0, stdout: '', stderr: '' }; },
  };
}

function okTurn(req: WireTurnRequest, text: string, toolCalls: WireTurnResult['toolCalls'] = []): WireTurnResult {
  return {
    ok: true,
    protocolUsed: 'anthropic-messages',
    resolvedModel: req.model.id,
    resolvedProvider: req.model.provider,
    ttftMs: 2,
    thinking: '',
    text,
    toolCalls,
    usage: { inputTokens: 120, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0 },
  };
}

describe('Branch-lineage prompt cache and tree-derived branch todos', () => {
  it('derives branch-scoped todos from session entries and falls back to legacy todos only when tree has zero todo_write entries', () => {
    const legacyEntries: SessionTreeEntry[] = [
      { id: 'u1', parentId: null, timestamp: '2026-12-23T00:00:00Z', kind: 'user', title: 'User', content: 'hi', harnessMode: 'pi-sovereign' },
      { id: 'a1', parentId: 'u1', timestamp: '2026-12-23T00:00:01Z', kind: 'assistant', title: 'Assistant', content: 'ok', harnessMode: 'pi-sovereign' },
    ];
    const legacyTodos = [{ id: 'legacy-1', title: 'Legacy task', status: 'pending' as const }];
    expect(resolveBranchTodos(legacyEntries, 'a1', legacyTodos)).toEqual(legacyTodos);

    const treeWithBranchTodos: SessionTreeEntry[] = [
      ...legacyEntries,
      { id: 'u2a', parentId: 'a1', timestamp: '2026-12-23T00:00:02Z', kind: 'user', title: 'User', content: 'branch A', harnessMode: 'pi-sovereign' },
      {
        id: 'tr2a',
        parentId: 'u2a',
        timestamp: '2026-12-23T00:00:03Z',
        kind: 'tool_result',
        title: 'Tool Result (todo_write)',
        toolName: 'todo_write',
        toolStatus: 'completed',
        isError: false,
        content: JSON.stringify({
          ok: true,
          todos: [
            { id: 't-branch-a-1', title: 'Branch A Task 1', status: 'in_progress' },
            { id: 't-branch-a-2', title: 'Branch A Task 2', status: 'pending' },
          ],
        }),
        harnessMode: 'pi-sovereign',
      },
      { id: 'a2a', parentId: 'tr2a', timestamp: '2026-12-23T00:00:04Z', kind: 'assistant', title: 'Assistant', content: 'done A', harnessMode: 'pi-sovereign' },
      { id: 'u2b', parentId: 'a1', timestamp: '2026-12-23T00:00:05Z', kind: 'user', title: 'User', content: 'branch B', harnessMode: 'pi-sovereign' },
      { id: 'a2b', parentId: 'u2b', timestamp: '2026-12-23T00:00:06Z', kind: 'assistant', title: 'Assistant', content: 'done B', harnessMode: 'pi-sovereign' },
    ];

    expect(resolveBranchTodos(treeWithBranchTodos, 'a2a', legacyTodos).map((t) => t.id)).toEqual(['t-branch-a-1', 't-branch-a-2']);
    expect(resolveBranchTodos(treeWithBranchTodos, 'a2b', legacyTodos)).toEqual([]);
    expect(resolveBranchTodos(treeWithBranchTodos, 'a1', legacyTodos)).toEqual([]);
    expect(deriveBranchPromptKey(treeWithBranchTodos, 'a2a')).toBe('a2a');
    expect(deriveBranchPromptKey(treeWithBranchTodos, null)).toBe('__root__');
  });

  it('keeps bounded per-session LRU branch slots and preserves single-argument SessionPromptCache compatibility', () => {
    const decision = makeDecision();
    const cache = new SessionPromptCache({ maxBranchesPerSession: 2 });
    const baseParams = {
      model: FRONTIER_MODEL,
      decision,
      diy: DIY,
      strengthProfile: 'strong-pi' as const,
      capabilities: { platform: 'linux' as const, workspaceRoot: '/tmp/ws' },
    };

    const a = cache.getOrCompile('sess-lru', { ...baseParams, activeToolNames: ['read_file', 'delegate_subagent'] }, 'leaf-a');
    const b = cache.getOrCompile('sess-lru', { ...baseParams, activeToolNames: ['read_file'] }, 'leaf-b');
    expect(a.fromCache).toBe(false);
    expect(b.fromCache).toBe(false);
    // Touch leaf-a so leaf-b becomes LRU
    expect(cache.getOrCompile('sess-lru', { ...baseParams, activeToolNames: ['read_file', 'delegate_subagent'] }, 'leaf-a').fromCache).toBe(true);
    // Adding leaf-c evicts leaf-b, keeping leaf-a and leaf-c
    cache.getOrCompile('sess-lru', { ...baseParams, activeToolNames: ['read_file', 'grep_search'] }, 'leaf-c');
    expect(cache.has('sess-lru', 'leaf-a')).toBe(true);
    expect(cache.has('sess-lru', 'leaf-b')).toBe(false);
    expect(cache.has('sess-lru', 'leaf-c')).toBe(true);
    // Single-argument API remains backward-compatible
    expect(cache.has('sess-lru')).toBe(true);
    expect(cache.get('sess-lru')).toBeDefined();
    expect(cache.invalidate('sess-lru', 'leaf-a')).toBe(true);
    expect(cache.has('sess-lru', 'leaf-a')).toBe(false);
    expect(cache.has('sess-lru', 'leaf-c')).toBe(true);
    expect(cache.invalidate('sess-lru')).toBe(true);
    expect(cache.has('sess-lru')).toBe(false);
  });

  it('isolates post-compaction memory and todos across sibling branches and reuses branch prompt cache on B -> A switches', async () => {
    const decision = makeDecision();
    const workspace = makeWorkspace();
    const memoryStore = new DeclarativeMemoryStore({ memoryRaw: 'MEMORY_V1_ROOT' });
    const promptCache = new SessionPromptCache();

    // 1. Root turn with MEMORY_V1_ROOT
    const rootRes = await runAdaptiveAgentLoop({
      prompt: 'Initialize session',
      sessionId: 'sess-iso',
      model: FRONTIER_MODEL,
      decision,
      diy: DIY,
      strengthProfile: 'strong-pi',
      tieredTools: true,
      workspace,
      promptCache,
      memoryStore,
      conversationDate: '2026-12-23',
      streamTurn: async (req) => okTurn(req, 'Root ready.'),
    });
    const rootLeafId = rootRes.entries.at(-1)!.id;
    expect(rootRes.compiledPrompt.combinedText).toContain('MEMORY_V1_ROOT');
    expect(rootRes.compiledPrompt.combinedText).not.toContain('MEMORY_V2_BRANCH_A');

    // 2. Branch A forks from rootLeafId: discovers delegate_subagent, writes todos, mutates MEMORY.md, and compacts
    let branchATurn = 0;
    const branchARes = await runAdaptiveAgentLoop({
      prompt: 'Branch A work',
      sessionId: 'sess-iso',
      model: FRONTIER_MODEL,
      decision,
      diy: DIY,
      strengthProfile: 'strong-pi',
      tieredTools: true,
      workspace,
      promptCache,
      memoryStore,
      priorEntries: rootRes.entries,
      activeLeafId: rootLeafId,
      conversationDate: '2026-12-23',
      streamTurn: async (req) => {
        branchATurn += 1;
        if (branchATurn === 1) {
          return okTurn(req, 'Searching tools and recording tasks.', [
            { id: 'c1', name: 'tool_search', input: { query: 'delegate_subagent' } },
            {
              id: 'c2',
              name: 'todo_write',
              input: {
                todos: [
                  { id: 't-branch-a-1', title: 'Branch A task 1', status: 'in_progress' },
                  { id: 't-branch-a-2', title: 'Branch A task 2', status: 'pending' },
                ],
              },
            },
            { id: 'c3', name: 'memory_manage', input: { action: 'add', target: 'MEMORY.md', content: 'MEMORY_V2_BRANCH_A' } },
          ]);
        }
        return okTurn(req, 'Branch A step completed with detailed notes. '.repeat(35));
      },
    });
    const branchAPreCompactLeaf = branchARes.entries.at(-1)!.id;
    expect(branchARes.todos.map((t) => t.id)).toEqual(['t-branch-a-1', 't-branch-a-2']);

    // Manual compaction on Branch A freezes MEMORY_V2_BRANCH_A on Branch A only
    const compactARes = await runAdaptiveAgentLoop({
      prompt: '/compact focus on Branch A',
      sessionId: 'sess-iso',
      model: FRONTIER_MODEL,
      decision,
      diy: DIY,
      strengthProfile: 'strong-pi',
      tieredTools: true,
      workspace,
      promptCache,
      memoryStore,
      priorEntries: branchARes.entries,
      activeLeafId: branchAPreCompactLeaf,
      contextPolicy: { keepRecentTurns: 1 },
      conversationDate: '2026-12-23',
      streamTurn: async (req) => okTurn(req, ''),
    });
    const branchALeafId = compactARes.entries.at(-1)!.id;
    expect(compactARes.compactionsTriggered).toBe(1);
    expect(compactARes.compiledPrompt.combinedText).toContain('MEMORY_V2_BRANCH_A');
    expect(compactARes.compiledPrompt.activeToolNames).toContain('delegate_subagent');

    // 3. Branch B forks from pre-compaction rootLeafId: MUST NOT see MEMORY_V2_BRANCH_A or Branch A todos
    const branchBCompiledEvents: Array<{ fromCache: boolean }> = [];
    const branchBRes = await runAdaptiveAgentLoop({
      prompt: 'Branch B work',
      sessionId: 'sess-iso',
      model: FRONTIER_MODEL,
      decision,
      diy: DIY,
      strengthProfile: 'strong-pi',
      tieredTools: true,
      workspace,
      promptCache,
      memoryStore,
      priorEntries: compactARes.entries,
      activeLeafId: rootLeafId,
      initialTodos: compactARes.todos,
      conversationDate: '2026-12-23',
      onLoopEvent: (ev) => {
        if (ev.type === 'prompt_compiled') branchBCompiledEvents.push({ fromCache: ev.fromCache });
      },
      streamTurn: async (req) => okTurn(req, 'Branch B reply.'),
    });
    expect(branchBCompiledEvents[0]?.fromCache).toBe(true);
    expect(branchBRes.compiledPrompt.combinedText).toContain('MEMORY_V1_ROOT');
    expect(branchBRes.compiledPrompt.combinedText).not.toContain('MEMORY_V2_BRANCH_A');
    expect(branchBRes.compiledPrompt.activeToolNames).not.toContain('delegate_subagent');
    expect(branchBRes.todos).toEqual([]);

    // 4. Switch back B -> A: MUST hit Branch A prompt cache (`fromCache === true`) and restore Branch A todos
    const branchAResumeEvents: Array<{ fromCache: boolean }> = [];
    const branchAResume = await runAdaptiveAgentLoop({
      prompt: 'Continue Branch A',
      sessionId: 'sess-iso',
      model: FRONTIER_MODEL,
      decision,
      diy: DIY,
      strengthProfile: 'strong-pi',
      tieredTools: true,
      workspace,
      promptCache,
      memoryStore,
      priorEntries: branchBRes.entries,
      activeLeafId: branchALeafId,
      conversationDate: '2026-12-23',
      onLoopEvent: (ev) => {
        if (ev.type === 'prompt_compiled') branchAResumeEvents.push({ fromCache: ev.fromCache });
      },
      streamTurn: async (req) => okTurn(req, 'Branch A resumed.'),
    });
    expect(branchAResumeEvents[0]?.fromCache).toBe(true);
    expect(branchAResume.compiledPrompt.combinedText).toContain('MEMORY_V2_BRANCH_A');
    expect(branchAResume.compiledPrompt.activeToolNames).toContain('delegate_subagent');
    expect(branchAResume.todos.map((t) => t.id)).toEqual(['t-branch-a-1', 't-branch-a-2']);
  });

  it('pins frozenMemorySnapshot per branch across volatile tail refreshes (gitDirtyCount & preview) and mid-run tool discovery', async () => {
    const decision = makeDecision();
    const cache = new SessionPromptCache();
    const memoryStore = new DeclarativeMemoryStore({ memoryEntries: ['EPOCH_1_ROOT'] });
    const base = {
      model: FRONTIER_MODEL,
      decision,
      diy: DIY,
      strengthProfile: 'strong-pi' as const,
      conversationDate: '2026-12-23',
    };

    // Branch A compiles with EPOCH_1_ROOT at gitDirtyCount=0
    const a1 = cache.getOrCompile(
      'sess-pin-branch',
      { ...base, capabilities: { platform: 'linux', workspaceRoot: '/tmp/ws', gitDirtyCount: 0 }, memory: memoryStore.getState() },
      'leaf-a',
    );
    expect(a1.fromCache).toBe(false);
    expect(a1.prompt.systemBlocks[2]).toContain('EPOCH_1_ROOT');
    expect(a1.prompt.systemBlocks[2]).toContain('gitDirtyFiles=0');

    // Mid-epoch memory mutation + gitDirtyCount drift on Branch A (0 -> 2) hits cache without invalidating systemBlocks[2]
    memoryStore.add('MEMORY.md', 'MID_EPOCH_DRIFT_SHOULD_STAY_FROZEN');
    const a2 = cache.getOrCompile(
      'sess-pin-branch',
      { ...base, capabilities: { platform: 'linux', workspaceRoot: '/tmp/ws', gitDirtyCount: 2 }, memory: memoryStore.getState() },
      'leaf-a',
    );
    expect(a2.fromCache).toBe(true);
    expect(a2.prompt.systemBlocks).toEqual(a1.prompt.systemBlocks);
    expect(a2.prompt.systemBlocks[2]).toContain('gitDirtyFiles=0');
    expect(a2.prompt.systemBlocks[2]).toContain('EPOCH_1_ROOT');
    expect(a2.prompt.systemBlocks[2]).not.toContain('MID_EPOCH_DRIFT_SHOULD_STAY_FROZEN');

    // Hashed config change on Branch A recompiles while keeping both memory and runtime snapshots pinned
    const a3 = cache.getOrCompile(
      'sess-pin-branch',
      {
        ...base,
        startInstruction: 'branch-a-focus',
        capabilities: { platform: 'linux', workspaceRoot: '/tmp/ws', gitDirtyCount: 2 },
        memory: memoryStore.getState(),
      },
      'leaf-a',
    );
    expect(a3.fromCache).toBe(false);
    expect(a3.prompt.systemBlocks[2]).toContain('branch-a-focus');
    expect(a3.prompt.systemBlocks[2]).toContain('gitDirtyFiles=0');
    expect(a3.prompt.systemBlocks[2]).toContain('EPOCH_1_ROOT');
    expect(a3.prompt.systemBlocks[2]).not.toContain('MID_EPOCH_DRIFT_SHOULD_STAY_FROZEN');
    expect(a3.prompt.cachePrefixPreserved).toBe(true);

    // Read-only preview on Branch A stays pinned without mutating cache
    const prevA = previewSessionPrompt(
      cache,
      'sess-pin-branch',
      {
        ...base,
        startInstruction: 'preview-only-focus',
        capabilities: { platform: 'linux', workspaceRoot: '/tmp/ws', gitDirtyCount: 5 },
        memory: memoryStore.getState(),
      },
      'leaf-a',
    );
    expect(prevA.fromCache).toBe(false);
    expect(prevA.prompt.systemBlocks[2]).toContain('preview-only-focus');
    expect(prevA.prompt.systemBlocks[2]).toContain('gitDirtyFiles=0');
    expect(prevA.prompt.systemBlocks[2]).toContain('EPOCH_1_ROOT');
    expect(prevA.prompt.systemBlocks[2]).not.toContain('MID_EPOCH_DRIFT_SHOULD_STAY_FROZEN');
    expect(cache.get('sess-pin-branch', 'leaf-a')?.systemBlocks[2]).toContain('branch-a-focus');
    expect(cache.get('sess-pin-branch', 'leaf-a')?.systemBlocks[2]).not.toContain('preview-only-focus');

    // Sibling Branch B starts fresh with current live memory (EPOCH_1_ROOT + MID_EPOCH_DRIFT...) and stays isolated from Branch A
    const b1 = cache.getOrCompile(
      'sess-pin-branch',
      { ...base, capabilities: { platform: 'linux', workspaceRoot: '/tmp/ws', gitDirtyCount: 0 }, memory: memoryStore.getState() },
      'leaf-b',
    );
    expect(b1.prompt.systemBlocks[2]).toContain('MID_EPOCH_DRIFT_SHOULD_STAY_FROZEN');
    expect(cache.get('sess-pin-branch', 'leaf-a')?.systemBlocks[2]).not.toContain('MID_EPOCH_DRIFT_SHOULD_STAY_FROZEN');

    // Live loop mid-run tool_search detach also preserves epoch memory without drifting
    const loopMem = new DeclarativeMemoryStore({ memoryRaw: 'LOOP_EPOCH_1' });
    const loopCache = new SessionPromptCache();
    const workspace = makeWorkspace();
    const rootRes = await runAdaptiveAgentLoop({
      prompt: 'Start',
      sessionId: 'sess-tool-detach',
      model: FRONTIER_MODEL,
      decision,
      diy: DIY,
      strengthProfile: 'strong-pi',
      tieredTools: true,
      workspace,
      promptCache: loopCache,
      memoryStore: loopMem,
      conversationDate: '2026-12-23',
      streamTurn: async (req) => okTurn(req, 'Started.'),
    });
    const rootLeaf = rootRes.entries.at(-1)!.id;
    let step = 0;
    const toolRes = await runAdaptiveAgentLoop({
      prompt: 'Mutate memory and discover tool',
      sessionId: 'sess-tool-detach',
      model: FRONTIER_MODEL,
      decision,
      diy: DIY,
      strengthProfile: 'strong-pi',
      tieredTools: true,
      workspace,
      promptCache: loopCache,
      memoryStore: loopMem,
      priorEntries: rootRes.entries,
      activeLeafId: rootLeaf,
      conversationDate: '2026-12-23',
      streamTurn: async (req) => {
        step += 1;
        if (step === 1) {
          return okTurn(req, 'Updating memory and searching tool.', [
            { id: 'm1', name: 'memory_manage', input: { action: 'add', target: 'MEMORY.md', content: 'SHOULD_STAY_FROZEN_ON_TOOL_DETACH' } },
            { id: 't1', name: 'tool_search', input: { query: 'delegate_subagent' } },
          ]);
        }
        return okTurn(req, 'Done.');
      },
    });
    expect(toolRes.compiledPrompt.activeToolNames).toContain('delegate_subagent');
    expect(toolRes.compiledPrompt.systemBlocks[2]).toContain('LOOP_EPOCH_1');
    expect(toolRes.compiledPrompt.systemBlocks[2]).not.toContain('SHOULD_STAY_FROZEN_ON_TOOL_DETACH');
  });
});

import { describe, expect, it } from 'vitest';
import type {
  CompiledSystemPrompt,
  ModelDescriptor,
  OsmatDiyProfile,
  PromptCachePort,
} from '@osmat/protocol';
import {
  DeclarativeMemoryStore,
  SessionPromptCache,
  analyzeTaskPrompt,
  compileThreeTierSystemPrompt,
  previewSessionPrompt,
  routeTaskAndModel,
} from '../src/index.js';

const CLAUDE_MODEL: ModelDescriptor = {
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
  profileName: 'FreezeTest',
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

function makeDecision(mode: 'pi-sovereign' | 'omo-guarded' = 'pi-sovereign') {
  return routeTaskAndModel(CLAUDE_MODEL, analyzeTaskPrompt('Edit project files'), DIY, mode);
}

describe('@osmat/harness — Epoch Memory Snapshot Pinning in SessionPromptCache', () => {
  it('keeps <frozen_declarative_memory> pinned across gitDirtyCount and guard tail refreshes until invalidation', () => {
    const cache = new SessionPromptCache();
    const memoryStore = new DeclarativeMemoryStore({
      memoryEntries: ['FROZEN_EPOCH_1_MEMORY'],
      userEntries: ['FROZEN_EPOCH_1_USER'],
    });
    const decision = makeDecision('omo-guarded');
    const sessionId = 'sess-epoch-pin';

    const compileTurn = (gitDirtyCount: number) =>
      cache.getOrCompile(sessionId, {
        model: CLAUDE_MODEL,
        decision,
        diy: DIY,
        conversationDate: '2026-12-23',
        capabilities: { platform: 'linux', workspaceRoot: '/repo', gitBranch: 'main', gitDirtyCount },
        memory: memoryStore.getState(),
      });

    // Turn 1: captures epoch-1 memory snapshot
    const turn1 = compileTurn(0);
    expect(turn1.fromCache).toBe(false);
    expect(turn1.prompt.systemBlocks[2]).toContain('FROZEN_EPOCH_1_MEMORY');
    expect(turn1.prompt.systemBlocks[2]).toContain('FROZEN_EPOCH_1_USER');
    expect(turn1.prompt.systemBlocks[2]).toContain('gitDirtyFiles=0');
    expect(turn1.prompt.frozenMemorySnapshot).toEqual({
      memoryEntries: ['FROZEN_EPOCH_1_MEMORY'],
      userEntries: ['FROZEN_EPOCH_1_USER'],
      memoryLimit: 2200,
      userLimit: 1375,
    });

    // Mutate DeclarativeMemoryStore mid-epoch
    memoryStore.add('MEMORY.md', 'MUTATED_MID_SESSION_MEMORY_SHOULD_STAY_FROZEN');
    memoryStore.add('USER.md', 'MUTATED_MID_SESSION_USER_SHOULD_STAY_FROZEN');

    // Turn 2: gitDirtyCount drifts 0 -> 1 (cache miss on tail), memory MUST stay frozen
    const turn2 = compileTurn(1);
    expect(turn2.fromCache).toBe(false);
    expect(turn2.prompt.systemBlocks[2]).toContain('gitDirtyFiles=1');
    expect(turn2.prompt.systemBlocks[2]).toContain('FROZEN_EPOCH_1_MEMORY');
    expect(turn2.prompt.systemBlocks[2]).toContain('FROZEN_EPOCH_1_USER');
    expect(turn2.prompt.systemBlocks[2]).not.toContain('MUTATED_MID_SESSION_MEMORY_SHOULD_STAY_FROZEN');
    expect(turn2.prompt.systemBlocks[2]).not.toContain('MUTATED_MID_SESSION_USER_SHOULD_STAY_FROZEN');
    expect(turn2.prompt.systemBlocks.slice(0, 2)).toEqual(turn1.prompt.systemBlocks.slice(0, 2));
    expect(turn2.prompt.stablePrefixHash).toBe(turn1.prompt.stablePrefixHash);
    expect(turn2.prompt.cachePrefixPreserved).toBe(true);

    // Turn 3: same gitDirtyCount=1 hits cache
    const turn3 = compileTurn(1);
    expect(turn3.fromCache).toBe(true);
    expect(turn3.prompt.combinedText).toBe(turn2.prompt.combinedText);

    // Turn 4: another tail refresh (gitDirtyCount=3 + active guard) still keeps epoch-1 memory
    decision.enabledGuards = ['financial-checkout-fence'];
    const turn4 = compileTurn(3);
    expect(turn4.fromCache).toBe(false);
    expect(turn4.prompt.systemBlocks[2]).toContain('gitDirtyFiles=3');
    expect(turn4.prompt.systemBlocks[2]).toContain('activeGuards=financial-checkout-fence');
    expect(turn4.prompt.systemBlocks[2]).toContain('FROZEN_EPOCH_1_MEMORY');
    expect(turn4.prompt.systemBlocks[2]).not.toContain('MUTATED_MID_SESSION_MEMORY_SHOULD_STAY_FROZEN');
    expect(turn4.prompt.systemBlocks.slice(0, 2)).toEqual(turn1.prompt.systemBlocks.slice(0, 2));
    expect(turn4.prompt.stablePrefixHash).toBe(turn1.prompt.stablePrefixHash);
    expect(turn4.prompt.cachePrefixPreserved).toBe(true);

    // Explicit invalidation (compaction / session reset) starts a new epoch
    expect(cache.invalidate(sessionId)).toBe(true);
    const turn5 = compileTurn(3);
    expect(turn5.fromCache).toBe(false);
    expect(turn5.prompt.systemBlocks[2]).toContain('FROZEN_EPOCH_1_MEMORY');
    expect(turn5.prompt.systemBlocks[2]).toContain('MUTATED_MID_SESSION_MEMORY_SHOULD_STAY_FROZEN');
    expect(turn5.prompt.systemBlocks[2]).toContain('MUTATED_MID_SESSION_USER_SHOULD_STAY_FROZEN');
    expect(turn5.prompt.stablePrefixHash).toBe(turn1.prompt.stablePrefixHash);
    expect(turn5.prompt.cachePrefixPreserved).toBe(true);
  });

  it('unfreezes memory after invalidateAll() and clear() and defensively clones caller arrays', () => {
    const cache = new SessionPromptCache();
    const decision = makeDecision('pi-sovereign');
    const mutableMemoryEntries = ['INITIAL_FACT'];
    const mutableUserEntries = ['INITIAL_USER'];

    const baseParams = (gitDirtyCount: number) => ({
      model: CLAUDE_MODEL,
      decision,
      diy: DIY,
      conversationDate: '2026-12-23',
      capabilities: { platform: 'linux' as const, workspaceRoot: '/repo', gitBranch: 'main', gitDirtyCount },
      memory: { memoryEntries: mutableMemoryEntries, userEntries: mutableUserEntries, memoryLimit: 2200, userLimit: 1375 },
    });

    const first = cache.getOrCompile('sess-clone', baseParams(0));
    expect(first.prompt.frozenMemorySnapshot?.memoryEntries).toEqual(['INITIAL_FACT']);

    // Mutate source arrays in place AND mutate returned prompt's snapshot array
    mutableMemoryEntries.push('IN_PLACE_MUTATED_FACT');
    mutableUserEntries.push('IN_PLACE_MUTATED_USER');

    const second = cache.getOrCompile('sess-clone', baseParams(1));
    expect(second.prompt.systemBlocks[2]).not.toContain('IN_PLACE_MUTATED_FACT');
    expect(second.prompt.systemBlocks[2]).not.toContain('IN_PLACE_MUTATED_USER');

    // invalidateAll() starts a fresh epoch while preserving lastPrefixHash
    cache.invalidateAll();
    const afterInvalidateAll = cache.getOrCompile('sess-clone', baseParams(1));
    expect(afterInvalidateAll.prompt.systemBlocks[2]).toContain('IN_PLACE_MUTATED_FACT');
    expect(afterInvalidateAll.prompt.cachePrefixPreserved).toBe(true);

    // clear() also starts a fresh epoch
    mutableMemoryEntries.push('POST_CLEAR_FACT');
    cache.clear();
    const afterClear = cache.getOrCompile('sess-clone', baseParams(2));
    expect(afterClear.prompt.systemBlocks[2]).toContain('POST_CLEAR_FACT');
  });

  it('reuses cached frozenMemorySnapshot in previewSessionPrompt without mutating live cache', () => {
    const cache = new SessionPromptCache();
    const memoryStore = new DeclarativeMemoryStore({ memoryEntries: ['EPOCH_1_ONLY'] });
    const decision = makeDecision('pi-sovereign');

    const live = cache.getOrCompile('sess-preview', {
      model: CLAUDE_MODEL,
      decision,
      diy: DIY,
      conversationDate: '2026-12-23',
      capabilities: { platform: 'linux', workspaceRoot: '/repo', gitDirtyCount: 0 },
      memory: memoryStore.getState(),
    });

    memoryStore.add('MEMORY.md', 'UNFROZEN_PREVIEW_LEAK');

    const preview = previewSessionPrompt(cache, 'sess-preview', {
      model: CLAUDE_MODEL,
      decision,
      diy: DIY,
      conversationDate: '2026-12-23',
      capabilities: { platform: 'linux', workspaceRoot: '/repo', gitDirtyCount: 4 },
      memory: memoryStore.getState(),
    });

    expect(preview.fromCache).toBe(false);
    expect(preview.prompt.systemBlocks[2]).toContain('gitDirtyFiles=4');
    expect(preview.prompt.systemBlocks[2]).toContain('EPOCH_1_ONLY');
    expect(preview.prompt.systemBlocks[2]).not.toContain('UNFROZEN_PREVIEW_LEAK');
    expect(preview.prompt.cachePrefixPreserved).toBe(true);
    // Live cache remains untouched (still holding gitDirtyCount=0 entry)
    expect(cache.get('sess-preview')?.configurationHash).toBe(live.prompt.configurationHash);
    expect(cache.get('sess-preview')?.systemBlocks[2]).toContain('gitDirtyFiles=0');
  });

  it('falls back cleanly when a custom PromptCachePort holds an entry without frozenMemorySnapshot', () => {
    const decision = makeDecision('pi-sovereign');
    const store = new Map<string, CompiledSystemPrompt>();
    const legacyCache: PromptCachePort = {
      get: (id) => store.get(id),
      set: (id, prompt) => { store.set(id, prompt); },
      has: (id) => store.has(id),
      invalidate: (id) => store.delete(id),
    };

    const legacyEntry = compileThreeTierSystemPrompt({
      model: CLAUDE_MODEL,
      decision,
      diy: DIY,
      conversationDate: '2026-12-23',
      capabilities: { platform: 'linux', workspaceRoot: '/repo', gitDirtyCount: 0 },
      memory: { memoryEntries: ['LEGACY_FACT'], userEntries: [] },
    });
    delete legacyEntry.frozenMemorySnapshot;
    legacyEntry.configurationHash = 'legacy-hash';
    legacyCache.set('sess-legacy', legacyEntry);

    const preview = previewSessionPrompt(legacyCache, 'sess-legacy', {
      model: CLAUDE_MODEL,
      decision,
      diy: DIY,
      conversationDate: '2026-12-23',
      capabilities: { platform: 'linux', workspaceRoot: '/repo', gitDirtyCount: 2 },
      memory: { memoryEntries: ['FALLBACK_LIVE_FACT'], userEntries: [] },
    });

    expect(preview.fromCache).toBe(false);
    expect(preview.prompt.systemBlocks[2]).toContain('FALLBACK_LIVE_FACT');
    expect(preview.prompt.frozenMemorySnapshot?.memoryEntries).toEqual(['FALLBACK_LIVE_FACT']);
  });
});

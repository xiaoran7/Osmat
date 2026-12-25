import { describe, expect, it } from 'vitest';
import type {
  CompiledSystemPrompt,
  ModelDescriptor,
  OsmatDiyProfile,
  PromptCachePort,
  SessionTreeEntry,
  SkillDocument,
  WireTurnRequest,
} from '@osmat/protocol';
import {
  buildAnthropicMessagesBody,
  buildGeminiGenerateContentBody,
  buildOpenAiCompletionsBody,
  buildOpenAiResponsesBody,
} from '@osmat/plugins';
import { resolvePreviewPrompt } from '../../../apps/server/src/prompt-preview.js';
import { createBranchPromptSlotTracker } from '../src/prompt-branch-slot.js';
import {
  DeclarativeMemoryStore,
  SessionPromptCache,
  SkillsRegistry,
  analyzeTaskPrompt,
  compileThreeTierSystemPrompt,
  previewSessionPrompt,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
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

const OPENAI_MODEL: ModelDescriptor = {
  ...CLAUDE_MODEL,
  id: 'openai/gpt-5.4',
  displayName: 'GPT-5.4',
  provider: 'openai',
  preferredWireApi: 'openai-responses',
};

const GEMINI_MODEL: ModelDescriptor = {
  ...CLAUDE_MODEL,
  id: 'google/gemini-2.5-pro',
  displayName: 'Gemini 2.5 Pro',
  provider: 'google',
  preferredWireApi: 'gemini-generate-content',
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

function makeDecision(
  mode: 'pi-sovereign' | 'omo-guarded' = 'pi-sovereign',
  promptText = 'Edit project files',
) {
  return routeTaskAndModel(CLAUDE_MODEL, analyzeTaskPrompt(promptText), DIY, mode);
}

function makeSkill(id: string, content: string): SkillDocument {
  return {
    id,
    name: id,
    category: 'code',
    summary: `Summary for ${id}`,
    enabled: true,
    autoLoad: false,
    builtin: false,
    requiresTools: [],
    content,
    scanStatus: 'clean',
    updatedAt: '2026-12-23T00:00:00.000Z',
  };
}

describe('@osmat/harness — Epoch Memory & Runtime Snapshot Pinning in SessionPromptCache', () => {
  it('keeps runtime snapshot and memory frozen across gitDirtyCount, checkout guard, and hybrid-auto plane changes until invalidation', () => {
    const cache = new SessionPromptCache();
    const memoryStore = new DeclarativeMemoryStore({
      memoryEntries: ['FROZEN_EPOCH_1_MEMORY'],
      userEntries: ['FROZEN_EPOCH_1_USER'],
    });
    const sessionId = 'sess-epoch-pin';
    const baseDecision = makeDecision('omo-guarded', 'Read README.md and summarize');
    const initialPlane = baseDecision.executionPlane;
    const initialGuards = [...baseDecision.enabledGuards];

    // Turn 1: captures epoch-1 memory and runtime snapshots
    const turn1 = cache.getOrCompile(sessionId, {
      model: CLAUDE_MODEL,
      decision: baseDecision,
      diy: DIY,
      conversationDate: '2026-12-23',
      capabilities: { platform: 'android', workspaceRoot: '/repo', gitBranch: 'main', gitDirtyCount: 0 },
      memory: memoryStore.getState(),
    });
    expect(turn1.fromCache).toBe(false);
    expect(turn1.prompt.systemBlocks[2]).toContain('FROZEN_EPOCH_1_MEMORY');
    expect(turn1.prompt.systemBlocks[2]).toContain('FROZEN_EPOCH_1_USER');
    expect(turn1.prompt.systemBlocks[2]).toContain('gitDirtyFiles=0');
    expect(turn1.prompt.systemBlocks[2]).toContain(`executionPlane=${initialPlane}`);
    expect(turn1.prompt.frozenMemorySnapshot).toEqual({
      memoryEntries: ['FROZEN_EPOCH_1_MEMORY'],
      userEntries: ['FROZEN_EPOCH_1_USER'],
      memoryLimit: 2200,
      userLimit: 1375,
    });
    expect(turn1.prompt.frozenRuntimeSnapshot).toEqual({
      platform: 'android',
      executionPlane: initialPlane,
      enabledGuards: initialGuards,
      gitDirtyCount: 0,
    });

    // Mutate DeclarativeMemoryStore mid-epoch
    memoryStore.add('MEMORY.md', 'MUTATED_MID_SESSION_MEMORY_SHOULD_STAY_FROZEN');
    memoryStore.add('USER.md', 'MUTATED_MID_SESSION_USER_SHOULD_STAY_FROZEN');

    // Turn 2: gitDirtyCount drifts 0 -> 3 -> cache hit with byte-identical systemBlocks[0..2]
    const turn2 = cache.getOrCompile(sessionId, {
      model: CLAUDE_MODEL,
      decision: baseDecision,
      diy: DIY,
      conversationDate: '2026-12-23',
      capabilities: { platform: 'android', workspaceRoot: '/repo', gitBranch: 'main', gitDirtyCount: 3 },
      memory: memoryStore.getState(),
    });
    expect(turn2.fromCache).toBe(true);
    expect(turn2.prompt.configurationHash).toBe(turn1.prompt.configurationHash);
    expect(turn2.prompt.systemBlocks).toEqual(turn1.prompt.systemBlocks);

    // Turn 3: checkout keyword flaps enabledGuards + Android hybrid-auto switches executionPlane -> still cache hit
    const checkoutDecision = makeDecision('omo-guarded', 'Please review the checkout payment flow in repo');
    checkoutDecision.executionPlane = initialPlane === 'phone-direct-api' ? 'cloud-hub' : 'phone-direct-api';
    expect(checkoutDecision.enabledGuards).toContain('financial-checkout-fence');
    const turn3 = cache.getOrCompile(sessionId, {
      model: CLAUDE_MODEL,
      decision: checkoutDecision,
      diy: DIY,
      conversationDate: '2026-12-23',
      capabilities: { platform: 'android', workspaceRoot: '/repo', gitBranch: 'main', gitDirtyCount: 3 },
      memory: memoryStore.getState(),
    });
    expect(turn3.fromCache).toBe(true);
    expect(turn3.prompt.configurationHash).toBe(turn1.prompt.configurationHash);
    expect(turn3.prompt.systemBlocks).toEqual(turn1.prompt.systemBlocks);

    // Turn 4: mid-epoch recompile from skill_manage / tool_search preserves BOTH frozenMemorySnapshot and frozenRuntimeSnapshot
    const turn4 = cache.getOrCompile(sessionId, {
      model: CLAUDE_MODEL,
      decision: checkoutDecision,
      diy: DIY,
      conversationDate: '2026-12-23',
      capabilities: { platform: 'android', workspaceRoot: '/repo', gitBranch: 'main', gitDirtyCount: 3 },
      memory: memoryStore.getState(),
      skills: [makeSkill('mid-epoch-skill', 'New skill content')],
      activeToolNames: [...checkoutDecision.activeTools, 'web_search'],
    });
    expect(turn4.fromCache).toBe(false);
    expect(turn4.prompt.systemBlocks[2]).toContain('mid-epoch-skill');
    expect(turn4.prompt.systemBlocks[2]).toContain('gitDirtyFiles=0');
    expect(turn4.prompt.systemBlocks[2]).toContain(`executionPlane=${initialPlane}`);
    expect(turn4.prompt.systemBlocks[2]).not.toContain('financial-checkout-fence');
    expect(turn4.prompt.systemBlocks[2]).toContain('FROZEN_EPOCH_1_MEMORY');
    expect(turn4.prompt.systemBlocks[2]).not.toContain('MUTATED_MID_SESSION_MEMORY_SHOULD_STAY_FROZEN');
    expect(turn4.prompt.frozenRuntimeSnapshot).toEqual({
      platform: 'android',
      executionPlane: initialPlane,
      enabledGuards: initialGuards,
      gitDirtyCount: 0,
    });
    expect(turn4.prompt.systemBlocks.slice(0, 2)).toEqual(turn1.prompt.systemBlocks.slice(0, 2));
    expect(turn4.prompt.stablePrefixHash).toBe(turn1.prompt.stablePrefixHash);
    expect(turn4.prompt.cachePrefixPreserved).toBe(true);

    // Explicit invalidation (compaction / session reset) starts a new epoch with fresh live runtime snapshot & memory
    expect(cache.invalidate(sessionId)).toBe(true);
    const turn5 = cache.getOrCompile(sessionId, {
      model: CLAUDE_MODEL,
      decision: checkoutDecision,
      diy: DIY,
      conversationDate: '2026-12-23',
      capabilities: { platform: 'android', workspaceRoot: '/repo', gitBranch: 'main', gitDirtyCount: 3 },
      memory: memoryStore.getState(),
    });
    expect(turn5.fromCache).toBe(false);
    expect(turn5.prompt.systemBlocks[2]).toContain('gitDirtyFiles=3');
    expect(turn5.prompt.systemBlocks[2]).toContain(`executionPlane=${checkoutDecision.executionPlane}`);
    expect(turn5.prompt.systemBlocks[2]).toContain('financial-checkout-fence');
    expect(turn5.prompt.systemBlocks[2]).toContain('MUTATED_MID_SESSION_MEMORY_SHOULD_STAY_FROZEN');
    expect(turn5.prompt.systemBlocks[2]).toContain('MUTATED_MID_SESSION_USER_SHOULD_STAY_FROZEN');
    expect(turn5.prompt.stablePrefixHash).toBe(turn1.prompt.stablePrefixHash);
    expect(turn5.prompt.cachePrefixPreserved).toBe(true);
  });

  it('unfreezes memory and runtime snapshot after invalidateAll(), clear(), and branchSlot.detachForCompaction, and defensively clones arrays', () => {
    const cache = new SessionPromptCache();
    const decision = makeDecision('pi-sovereign');
    decision.executionPlane = 'phone-direct-api';
    decision.enabledGuards = [];
    const mutableMemoryEntries = ['INITIAL_FACT'];
    const mutableUserEntries = ['INITIAL_USER'];

    const baseParams = (gitDirtyCount: number, startInstruction?: string) => ({
      model: CLAUDE_MODEL,
      decision,
      diy: DIY,
      conversationDate: '2026-12-23',
      startInstruction,
      capabilities: { platform: 'linux' as const, workspaceRoot: '/repo', gitBranch: 'main', gitDirtyCount },
      memory: { memoryEntries: mutableMemoryEntries, userEntries: mutableUserEntries, memoryLimit: 2200, userLimit: 1375 },
    });

    const first = cache.getOrCompile('sess-clone', baseParams(0));
    expect(first.prompt.frozenMemorySnapshot?.memoryEntries).toEqual(['INITIAL_FACT']);
    expect(first.prompt.frozenRuntimeSnapshot).toEqual({
      platform: 'linux',
      executionPlane: 'phone-direct-api',
      enabledGuards: [],
      gitDirtyCount: 0,
    });

    // Mutate caller arrays in place
    mutableMemoryEntries.push('IN_PLACE_MUTATED_FACT');
    mutableUserEntries.push('IN_PLACE_MUTATED_USER');
    decision.enabledGuards.push('financial-checkout-fence');
    decision.executionPlane = 'cloud-hub';

    // Force a mid-epoch recompile via startInstruction: frozen snapshots must stay unaffected by caller mutation
    const second = cache.getOrCompile('sess-clone', baseParams(1, 'recompile-trigger'));
    expect(second.fromCache).toBe(false);
    expect(second.prompt.systemBlocks[2]).not.toContain('IN_PLACE_MUTATED_FACT');
    expect(second.prompt.systemBlocks[2]).not.toContain('IN_PLACE_MUTATED_USER');
    expect(second.prompt.systemBlocks[2]).toContain('executionPlane=phone-direct-api');
    expect(second.prompt.systemBlocks[2]).toContain('activeGuards=none');
    expect(second.prompt.systemBlocks[2]).toContain('gitDirtyFiles=0');

    // invalidateAll() starts a fresh epoch while preserving lastPrefixHash
    cache.invalidateAll();
    const afterInvalidateAll = cache.getOrCompile('sess-clone', baseParams(1));
    expect(afterInvalidateAll.prompt.systemBlocks[2]).toContain('IN_PLACE_MUTATED_FACT');
    expect(afterInvalidateAll.prompt.systemBlocks[2]).toContain('executionPlane=cloud-hub');
    expect(afterInvalidateAll.prompt.systemBlocks[2]).toContain('activeGuards=financial-checkout-fence');
    expect(afterInvalidateAll.prompt.systemBlocks[2]).toContain('gitDirtyFiles=1');
    expect(afterInvalidateAll.prompt.cachePrefixPreserved).toBe(true);

    // clear() also starts a fresh epoch
    mutableMemoryEntries.push('POST_CLEAR_FACT');
    cache.clear();
    const afterClear = cache.getOrCompile('sess-clone', baseParams(2));
    expect(afterClear.prompt.systemBlocks[2]).toContain('POST_CLEAR_FACT');
    expect(afterClear.prompt.systemBlocks[2]).toContain('gitDirtyFiles=2');

    // branchSlot.detachForCompaction clears the active branch slot so the next compile refreshes runtime snapshot
    const entries: SessionTreeEntry[] = [
      { id: 'e1', parentId: null, kind: 'user', createdAt: '2026-12-23T00:00:00.000Z', content: 'hi' },
    ];
    const slot = createBranchPromptSlotTracker({
      promptCache: cache,
      sessionId: 'sess-compact',
      entries,
      startLeafId: 'e1',
    });
    const beforeCompact = cache.getOrCompile('sess-compact', baseParams(0), slot.currentKey());
    expect(beforeCompact.prompt.systemBlocks[2]).toContain('gitDirtyFiles=0');

    entries.push({ id: 'e2', parentId: 'e1', kind: 'compaction', createdAt: '2026-12-23T00:01:00.000Z', content: 'summary' });
    slot.detachForCompaction(entries, 'e2');
    const afterCompact = cache.getOrCompile('sess-compact', baseParams(4), slot.currentKey());
    expect(afterCompact.fromCache).toBe(false);
    expect(afterCompact.prompt.systemBlocks[2]).toContain('gitDirtyFiles=4');
    expect(afterCompact.prompt.systemBlocks[2]).toContain('executionPlane=cloud-hub');
    expect(afterCompact.prompt.systemBlocks[2]).toContain('activeGuards=financial-checkout-fence');
  });

  it('keeps previewSessionPrompt and resolvePreviewPrompt read-only with exact runtime parity', () => {
    const cache = new SessionPromptCache();
    const memoryStore = new DeclarativeMemoryStore({ memoryEntries: ['EPOCH_1_ONLY'] });
    const decision = makeDecision('pi-sovereign');
    decision.executionPlane = 'phone-direct-api';

    const live = cache.getOrCompile('sess-preview', {
      model: CLAUDE_MODEL,
      decision,
      diy: DIY,
      conversationDate: '2026-12-23',
      capabilities: { platform: 'android', workspaceRoot: '/repo', gitDirtyCount: 0 },
      memory: memoryStore.getState(),
    });

    memoryStore.add('MEMORY.md', 'UNFROZEN_PREVIEW_LEAK');
    const driftedDecision = makeDecision('pi-sovereign', 'checkout payment');
    driftedDecision.executionPlane = 'cloud-hub';
    const driftedParams = {
      model: CLAUDE_MODEL,
      decision: driftedDecision,
      diy: DIY,
      conversationDate: '2026-12-23',
      capabilities: { platform: 'android' as const, workspaceRoot: '/repo', gitDirtyCount: 4 },
      memory: memoryStore.getState(),
    };

    // Exact parity on drifted runtime fields (cache hit, zero mutation)
    const previewHit = resolvePreviewPrompt({
      liveCache: cache,
      sessionId: 'sess-preview',
      compileParams: driftedParams,
    });
    expect(previewHit.fromCache).toBe(true);
    expect(previewHit.prompt.systemBlocks).toEqual(live.prompt.systemBlocks);

    // Hypothetical config change in preview still reuses frozen snapshots without mutating live cache
    const previewHypothetical = previewSessionPrompt(cache, 'sess-preview', {
      ...driftedParams,
      startInstruction: 'hypothetical-preview',
    });
    expect(previewHypothetical.fromCache).toBe(false);
    expect(previewHypothetical.prompt.systemBlocks[2]).toContain('hypothetical-preview');
    expect(previewHypothetical.prompt.systemBlocks[2]).toContain('gitDirtyFiles=0');
    expect(previewHypothetical.prompt.systemBlocks[2]).toContain('executionPlane=phone-direct-api');
    expect(previewHypothetical.prompt.systemBlocks[2]).toContain('EPOCH_1_ONLY');
    expect(previewHypothetical.prompt.systemBlocks[2]).not.toContain('UNFROZEN_PREVIEW_LEAK');
    expect(previewHypothetical.prompt.cachePrefixPreserved).toBe(true);

    // Live cache remains completely untouched
    expect(cache.get('sess-preview')?.configurationHash).toBe(live.prompt.configurationHash);
    expect(cache.get('sess-preview')?.systemBlocks[2]).not.toContain('hypothetical-preview');
  });

  it('falls back cleanly when a custom PromptCachePort holds an entry without frozenMemorySnapshot or frozenRuntimeSnapshot', () => {
    const decision = makeDecision('pi-sovereign');
    decision.executionPlane = 'phone-direct-api';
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
    delete legacyEntry.frozenRuntimeSnapshot;
    legacyEntry.configurationHash = 'legacy-hash';
    legacyCache.set('sess-legacy', legacyEntry);

    const liveDecision = makeDecision('pi-sovereign', 'checkout');
    liveDecision.executionPlane = 'cloud-hub';
    const preview = previewSessionPrompt(legacyCache, 'sess-legacy', {
      model: CLAUDE_MODEL,
      decision: liveDecision,
      diy: DIY,
      conversationDate: '2026-12-23',
      capabilities: { platform: 'linux', workspaceRoot: '/repo', gitDirtyCount: 2 },
      memory: { memoryEntries: ['FALLBACK_LIVE_FACT'], userEntries: [] },
    });

    expect(preview.fromCache).toBe(false);
    expect(preview.prompt.systemBlocks[2]).toContain('FALLBACK_LIVE_FACT');
    expect(preview.prompt.systemBlocks[2]).toContain('gitDirtyFiles=2');
    expect(preview.prompt.systemBlocks[2]).toContain('executionPlane=cloud-hub');
    expect(preview.prompt.systemBlocks[2]).toContain('financial-checkout-fence');
    expect(preview.prompt.frozenMemorySnapshot?.memoryEntries).toEqual(['FALLBACK_LIVE_FACT']);
    expect(preview.prompt.frozenRuntimeSnapshot).toEqual({
      platform: 'linux',
      executionPlane: 'cloud-hub',
      enabledGuards: liveDecision.enabledGuards,
      gitDirtyCount: 2,
    });
  });

  it('produces byte-identical system prefixes across all four wire builders during mid-epoch runtime drift', () => {
    const cache = new SessionPromptCache();
    const sessionId = 'sess-wire-prefix';
    const turn1Decision = makeDecision('omo-guarded', 'Inspect repository');
    turn1Decision.executionPlane = 'phone-direct-api';

    const turn1Prompt = cache.getOrCompile(sessionId, {
      model: CLAUDE_MODEL,
      decision: turn1Decision,
      diy: DIY,
      conversationDate: '2026-12-23',
      capabilities: { platform: 'android', workspaceRoot: '/repo', gitBranch: 'main', gitDirtyCount: 0 },
    });

    const turn2Decision = makeDecision('omo-guarded', 'Review checkout payment code');
    turn2Decision.executionPlane = 'cloud-hub';
    expect(turn2Decision.enabledGuards).toContain('financial-checkout-fence');

    const turn2Prompt = cache.getOrCompile(sessionId, {
      model: CLAUDE_MODEL,
      decision: turn2Decision,
      diy: DIY,
      conversationDate: '2026-12-23',
      capabilities: { platform: 'android', workspaceRoot: '/repo', gitBranch: 'main', gitDirtyCount: 3 },
    });

    expect(turn2Prompt.fromCache).toBe(true);

    const makeReq = (model: ModelDescriptor, systemBlocks: string[]): WireTurnRequest => ({
      endpointBase: 'https://api.example.test/v1',
      apiKey: 'test-key',
      model,
      effort: 'medium',
      systemBlocks,
      messages: [
        { role: 'user', content: 'Turn 1 prompt' },
        { role: 'assistant', content: 'Turn 1 response' },
        { role: 'user', content: 'Turn 2 prompt' },
      ],
      tools: [],
      maxOutputTokens: 2048,
    });

    const anth1 = buildAnthropicMessagesBody(makeReq(CLAUDE_MODEL, turn1Prompt.prompt.systemBlocks));
    const anth2 = buildAnthropicMessagesBody(makeReq(CLAUDE_MODEL, turn2Prompt.prompt.systemBlocks));
    expect(JSON.stringify(anth2.system)).toBe(JSON.stringify(anth1.system));

    const oaiResp1 = buildOpenAiResponsesBody(makeReq(OPENAI_MODEL, turn1Prompt.prompt.systemBlocks));
    const oaiResp2 = buildOpenAiResponsesBody(makeReq(OPENAI_MODEL, turn2Prompt.prompt.systemBlocks));
    expect(oaiResp2.instructions).toBe(oaiResp1.instructions);

    const oaiChat1 = buildOpenAiCompletionsBody(makeReq(OPENAI_MODEL, turn1Prompt.prompt.systemBlocks));
    const oaiChat2 = buildOpenAiCompletionsBody(makeReq(OPENAI_MODEL, turn2Prompt.prompt.systemBlocks));
    expect(JSON.stringify((oaiChat2.messages as unknown[])[0])).toBe(
      JSON.stringify((oaiChat1.messages as unknown[])[0]),
    );

    const gem1 = buildGeminiGenerateContentBody(makeReq(GEMINI_MODEL, turn1Prompt.prompt.systemBlocks));
    const gem2 = buildGeminiGenerateContentBody(makeReq(GEMINI_MODEL, turn2Prompt.prompt.systemBlocks));
    expect(JSON.stringify(gem2.systemInstruction)).toBe(JSON.stringify(gem1.systemInstruction));
  });

  it('freezes runtime snapshot fields in systemBlocks[2] until cache invalidation', () => {
    const cache = new SessionPromptCache();
    const decision = routeTaskAndModel(CLAUDE_MODEL, analyzeTaskPrompt('inspect'), DIY, 'omo-guarded');
    const compile = (gitDirtyCount: number) => cache.getOrCompile('dynamic', {
      model: CLAUDE_MODEL, decision, diy: DIY, conversationDate: '2026-12-21',
      capabilities: { platform: 'windows', workspaceRoot: '/repo', gitBranch: 'main', gitDirtyCount },
    });
    const initial = compile(0).prompt;
    const dirty = compile(3);
    decision.enabledGuards = ['financial-checkout-fence'];
    const guarded = compile(3);
    for (const res of [dirty, guarded]) {
      expect(res.fromCache).toBe(true);
      expect(res.prompt.systemBlocks).toEqual(initial.systemBlocks);
      expect(res.prompt.stablePrefixHash).toBe(initial.stablePrefixHash);
    }
    cache.invalidate('dynamic');
    const refreshed = compile(3);
    expect(refreshed.fromCache).toBe(false);
    expect(refreshed.prompt.systemBlocks[2]).toContain('gitDirtyFiles=3');
    expect(refreshed.prompt.systemBlocks[2]).toContain('activeGuards=financial-checkout-fence');
  });

  it('freezes all ProductHostCapabilities fields across mid-epoch tool_search recompiles and prevents newly appearing live fields from leaking', () => {
    const cache = new SessionPromptCache();
    const decision = makeDecision('pi-sovereign', 'Inspect device status');
    const capBlock = (text: string) => text.match(/<runtime_capabilities>[\s\S]*?<\/runtime_capabilities>/)?.[0] ?? '';

    const mutableShizuku = {
      installed: true,
      binderAlive: false,
      permissionGranted: false,
      serviceBound: false,
      uid: 2000,
      version: 13,
      armed: false,
      displayMode: 'main_screen' as const,
      virtualDisplayId: null,
      lastError: null,
    };
    const mutableTermux = {
      installed: true,
      runCommandGranted: false,
      prefixAccessible: false,
      builtinShellReady: true,
      lastError: null,
    };

    const turn1 = cache.getOrCompile('sess-caps-full', {
      model: CLAUDE_MODEL,
      decision,
      diy: DIY,
      conversationDate: '2026-12-25',
      capabilities: {
        platform: 'android',
        workspaceRoot: '/repo',
        gitBranch: 'main',
        gitDirtyCount: 0,
        shizuku: mutableShizuku,
        termux: mutableTermux,
        desktopDriverAvailable: false,
        adbDevicesCount: 0,
      },
      activeToolNames: ['read_file', 'tool_search'],
    });

    // Mutate nested capability objects in place and pass drifted live values during mid-epoch tool_search recompile
    mutableShizuku.binderAlive = true;
    mutableShizuku.permissionGranted = true;
    mutableShizuku.armed = true;
    mutableTermux.runCommandGranted = true;
    mutableTermux.prefixAccessible = true;

    const turn2 = cache.getOrCompile('sess-caps-full', {
      model: CLAUDE_MODEL,
      decision,
      diy: DIY,
      conversationDate: '2026-12-25',
      capabilities: {
        platform: 'android',
        workspaceRoot: '/repo',
        gitBranch: 'main',
        gitDirtyCount: 4,
        shizuku: { ...mutableShizuku, displayMode: 'virtual_display', virtualDisplayId: 7 },
        termux: { ...mutableTermux },
        desktopDriverAvailable: true,
        adbDevicesCount: 2,
      },
      activeToolNames: ['read_file', 'tool_search', 'grep_search'],
    });

    expect(turn2.fromCache).toBe(false);
    expect(capBlock(turn2.prompt.combinedText)).toBe(capBlock(turn1.prompt.combinedText));
    expect(turn2.prompt.combinedText).toContain('desktopDriverAvailable=false');
    expect(turn2.prompt.combinedText).toContain('adbDevicesCount=0');
    expect(turn2.prompt.combinedText).toContain('armed=false');
    expect(turn2.prompt.combinedText).toContain('runCommandGranted=false');

    // Second session without optional fields at epoch start must not leak newly appearing live fields mid-epoch
    const absent1 = cache.getOrCompile('sess-caps-absent', {
      model: CLAUDE_MODEL,
      decision,
      diy: DIY,
      conversationDate: '2026-12-25',
      capabilities: { platform: 'linux', workspaceRoot: '/repo' },
      activeToolNames: ['read_file', 'tool_search'],
    });
    const absent2 = cache.getOrCompile('sess-caps-absent', {
      model: CLAUDE_MODEL,
      decision,
      diy: DIY,
      conversationDate: '2026-12-25',
      capabilities: {
        platform: 'linux',
        workspaceRoot: '/repo',
        shizuku: mutableShizuku,
        termux: mutableTermux,
        desktopDriverAvailable: true,
        adbDevicesCount: 1,
      },
      activeToolNames: ['read_file', 'tool_search', 'grep_search'],
    });
    expect(capBlock(absent2.prompt.combinedText)).toBe(capBlock(absent1.prompt.combinedText));
    expect(absent2.prompt.combinedText).not.toContain('desktopDriverAvailable=');
    expect(absent2.prompt.combinedText).not.toContain('adbDevicesCount=');
    expect(absent2.prompt.combinedText).not.toContain('shizuku:');

    // Explicit invalidation starts a fresh epoch with updated live capabilities
    cache.invalidate('sess-caps-full');
    const refreshed = cache.getOrCompile('sess-caps-full', {
      model: CLAUDE_MODEL,
      decision,
      diy: DIY,
      conversationDate: '2026-12-25',
      capabilities: {
        platform: 'android',
        workspaceRoot: '/repo',
        gitBranch: 'main',
        gitDirtyCount: 4,
        shizuku: { ...mutableShizuku, displayMode: 'virtual_display', virtualDisplayId: 7 },
        termux: { ...mutableTermux },
        desktopDriverAvailable: true,
        adbDevicesCount: 2,
      },
      activeToolNames: ['read_file', 'tool_search', 'grep_search'],
    });
    expect(refreshed.prompt.combinedText).toContain('desktopDriverAvailable=true');
    expect(refreshed.prompt.combinedText).toContain('adbDevicesCount=2');
    expect(refreshed.prompt.combinedText).toContain('armed=true');
    expect(refreshed.prompt.combinedText).toContain('runCommandGranted=true');
  });

  it('falls back to live caps when a legacy FrozenRuntimeSnapshot omits optional capability fields', () => {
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
      conversationDate: '2026-12-25',
      capabilities: { platform: 'windows', workspaceRoot: '/repo', gitDirtyCount: 1 },
    });
    legacyEntry.frozenRuntimeSnapshot = {
      executionPlane: 'phone-direct-api',
      enabledGuards: [],
      gitDirtyCount: 1,
    };
    legacyEntry.configurationHash = 'legacy-runtime-only';
    legacyCache.set('sess-legacy-caps', legacyEntry);

    const preview = previewSessionPrompt(legacyCache, 'sess-legacy-caps', {
      model: CLAUDE_MODEL,
      decision,
      diy: DIY,
      conversationDate: '2026-12-25',
      capabilities: {
        platform: 'windows',
        workspaceRoot: '/repo',
        gitDirtyCount: 5,
        desktopDriverAvailable: true,
        adbDevicesCount: 2,
      },
    });
    expect(preview.fromCache).toBe(false);
    expect(preview.prompt.systemBlocks[2]).toContain('platform=windows');
    expect(preview.prompt.systemBlocks[2]).toContain('executionPlane=phone-direct-api');
    expect(preview.prompt.systemBlocks[2]).toContain('gitDirtyFiles=1');
    expect(preview.prompt.systemBlocks[2]).toContain('desktopDriverAvailable=true');
    expect(preview.prompt.systemBlocks[2]).toContain('adbDevicesCount=2');
  });

  it('keeps frozenSkills unchanged on toolsChanged-only mid-epoch tool_search recompile while refreshing on cache invalidation', async () => {
    const cache = new SessionPromptCache();
    const memoryStore = new DeclarativeMemoryStore({ memoryEntries: ['EPOCH_MEM'] });
    const skillsRegistry = new SkillsRegistry([]);
    const decision = makeDecision('pi-sovereign', 'Find files with grep');
    const observedVolatileBlocks: string[] = [];
    let turn = 0;

    const result = await runAdaptiveAgentLoop({
      sessionId: 'sess-skills-gate',
      prompt: 'Discover grep_search and finish.',
      endpointBase: 'https://api.example.test',
      apiKey: 'test-key',
      model: CLAUDE_MODEL,
      decision,
      diy: DIY,
      tieredTools: true,
      disableApprovals: true,
      promptCache: cache,
      memoryStore,
      skillsRegistry,
      conversationDate: '2026-12-25',
      workspace: {
        rootDir: '/repo',
        readFile: () => '',
        writeFile: () => {},
        listFiles: () => [],
        grep: () => [],
      },
      hostCapabilities: { platform: 'linux', workspaceRoot: '/repo', desktopDriverAvailable: false, adbDevicesCount: 0 },
      streamTurn: async (req) => {
        turn += 1;
        observedVolatileBlocks.push(req.systemBlocks[2] ?? '');
        if (turn === 1) {
          // External skill edit while loop is mid-epoch (skillsDirty stays false, cache slot stays valid)
          skillsRegistry.create({
            id: 'external-auto-skill',
            name: 'External Auto Skill',
            summary: 'Added externally mid-epoch',
            content: 'EXTERNAL_AUTO_SKILL_LEAK_SENTINEL',
            autoLoad: true,
          });
          return {
            ok: true,
            protocolUsed: 'anthropic-messages',
            resolvedModel: CLAUDE_MODEL.id,
            resolvedProvider: CLAUDE_MODEL.provider,
            ttftMs: 1,
            thinking: '',
            text: '',
            toolCalls: [{ id: 'tc_ts_1', name: 'tool_search', inputJson: '{}', input: { query: 'grep_search' } }],
            stopReason: 'tool_use',
            usage: { inputTokens: 400, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        }
        return {
          ok: true,
          protocolUsed: 'anthropic-messages',
          resolvedModel: CLAUDE_MODEL.id,
          resolvedProvider: CLAUDE_MODEL.provider,
          ttftMs: 1,
          thinking: '',
          text: 'Done.',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 420, outputTokens: 10, cacheReadTokens: 400, cacheWriteTokens: 0 },
        };
      },
    });

    expect(result.ok).toBe(true);
    expect(observedVolatileBlocks).toHaveLength(2);
    expect(observedVolatileBlocks[0]).not.toContain('EXTERNAL_AUTO_SKILL_LEAK_SENTINEL');
    expect(observedVolatileBlocks[1]).not.toContain('EXTERNAL_AUTO_SKILL_LEAK_SENTINEL');
    expect(observedVolatileBlocks[1]).toBe(observedVolatileBlocks[0]);

    // After explicit cache invalidation, the next run refreshes frozenSkills
    cache.invalidate('sess-skills-gate');
    const afterInvalidate = await runAdaptiveAgentLoop({
      sessionId: 'sess-skills-gate',
      prompt: 'Check skills after invalidation.',
      priorEntries: result.entries,
      activeLeafId: result.entries[result.entries.length - 1]?.id,
      endpointBase: 'https://api.example.test',
      apiKey: 'test-key',
      model: CLAUDE_MODEL,
      decision,
      diy: DIY,
      tieredTools: true,
      disableApprovals: true,
      promptCache: cache,
      memoryStore,
      skillsRegistry,
      conversationDate: '2026-12-25',
      workspace: {
        rootDir: '/repo',
        readFile: () => '',
        writeFile: () => {},
        listFiles: () => [],
        grep: () => [],
      },
      hostCapabilities: { platform: 'linux', workspaceRoot: '/repo', desktopDriverAvailable: false, adbDevicesCount: 0 },
      streamTurn: async (req) => ({
        ok: true,
        protocolUsed: 'anthropic-messages',
        resolvedModel: CLAUDE_MODEL.id,
        resolvedProvider: CLAUDE_MODEL.provider,
        ttftMs: 1,
        thinking: '',
        text: req.systemBlocks[2]?.includes('EXTERNAL_AUTO_SKILL_LEAK_SENTINEL') ? 'saw-skill' : 'missing-skill',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 450, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
      }),
    });
    expect(afterInvalidate.ok).toBe(true);
    expect(afterInvalidate.compiledPrompt.combinedText).toContain('EXTERNAL_AUTO_SKILL_LEAK_SENTINEL');
  });
});

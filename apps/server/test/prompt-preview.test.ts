/**
 * Behavioral regression tests for cold preview cache invalidation propagation (`prompt-preview.ts`).
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelDescriptor, OsmatDiyProfile } from '@osmat/protocol';
import {
  DeclarativeMemoryStore,
  SessionPromptCache,
  analyzeTaskPrompt,
  routeTaskAndModel,
} from '@osmat/harness';
import { ProductStore } from '../src/product-store.js';
import { resolvePreviewPrompt } from '../src/prompt-preview.js';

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

const DIY: OsmatDiyProfile = {
  profileName: 'PreviewSyncTest',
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
  return routeTaskAndModel(MODEL, analyzeTaskPrompt('Inspect repository'), DIY, 'pi-sovereign');
}

describe('resolvePreviewPrompt — liveCache invalidation propagation to isolatedPreviewCaches', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('propagates liveCache.invalidate(sessionId, branchKey) and liveCache.invalidate(sessionId) to cold preview entries', () => {
    const liveCache = new SessionPromptCache();
    const memoryStore = new DeclarativeMemoryStore({ memoryEntries: ['OLD_MEMORY_FACT'] });
    const decision = makeDecision();
    const compileParams = () => ({
      model: MODEL,
      decision,
      diy: DIY,
      conversationDate: '2026-12-25',
      capabilities: { platform: 'linux' as const, workspaceRoot: '/repo' },
      memory: memoryStore.getState(),
    });

    const b1Initial = resolvePreviewPrompt({
      liveCache,
      sessionId: 'cold-sess',
      branchKey: 'branch-1',
      compileParams: compileParams(),
    });
    const b2Initial = resolvePreviewPrompt({
      liveCache,
      sessionId: 'cold-sess',
      branchKey: 'branch-2',
      compileParams: compileParams(),
    });
    expect(b1Initial.fromCache).toBe(false);
    expect(b2Initial.fromCache).toBe(false);
    expect(b1Initial.prompt.combinedText).toContain('OLD_MEMORY_FACT');
    expect(liveCache.has('cold-sess')).toBe(false);

    // Mutate memory and invalidate only branch-1 on liveCache
    memoryStore.add('MEMORY.md', 'NEW_MEMORY_FACT');
    expect(liveCache.invalidate('cold-sess', 'branch-1')).toBe(false);

    const b1After = resolvePreviewPrompt({
      liveCache,
      sessionId: 'cold-sess',
      branchKey: 'branch-1',
      compileParams: compileParams(),
    });
    const b2StillFrozen = resolvePreviewPrompt({
      liveCache,
      sessionId: 'cold-sess',
      branchKey: 'branch-2',
      compileParams: compileParams(),
    });
    expect(b1After.fromCache).toBe(false);
    expect(b1After.prompt.combinedText).toContain('NEW_MEMORY_FACT');
    expect(b2StillFrozen.fromCache).toBe(true);
    expect(b2StillFrozen.prompt.combinedText).not.toContain('NEW_MEMORY_FACT');

    // Session-wide invalidate clears remaining branch-2
    expect(liveCache.invalidate('cold-sess')).toBe(false);
    const b2After = resolvePreviewPrompt({
      liveCache,
      sessionId: 'cold-sess',
      branchKey: 'branch-2',
      compileParams: compileParams(),
    });
    expect(b2After.fromCache).toBe(false);
    expect(b2After.prompt.combinedText).toContain('NEW_MEMORY_FACT');
  });

  it('propagates liveCache.invalidateAll() to all cold preview sessions', () => {
    const liveCache = new SessionPromptCache();
    const memoryStore = new DeclarativeMemoryStore({ userEntries: ['OLD_USER_FACT'] });
    const decision = makeDecision();
    const compileParams = () => ({
      model: MODEL,
      decision,
      diy: DIY,
      conversationDate: '2026-12-25',
      capabilities: { platform: 'linux' as const, workspaceRoot: '/repo' },
      memory: memoryStore.getState(),
    });

    resolvePreviewPrompt({ liveCache, sessionId: 'cold-a', compileParams: compileParams() });
    resolvePreviewPrompt({ liveCache, sessionId: 'cold-b', compileParams: compileParams() });

    memoryStore.add('USER.md', 'UPDATED_USER_FACT');
    liveCache.invalidateAll();

    const afterA = resolvePreviewPrompt({ liveCache, sessionId: 'cold-a', compileParams: compileParams() });
    const afterB = resolvePreviewPrompt({ liveCache, sessionId: 'cold-b', compileParams: compileParams() });
    expect(afterA.fromCache).toBe(false);
    expect(afterB.fromCache).toBe(false);
    expect(afterA.prompt.combinedText).toContain('UPDATED_USER_FACT');
    expect(afterB.prompt.combinedText).toContain('UPDATED_USER_FACT');
  });

  it('clears cold preview cache automatically when ProductStore invalidates promptCache on session update or skill mutation', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'osmat-preview-store-'));
    tempDirs.push(dataDir);
    const store = new ProductStore(dataDir);
    try {
      const session = store.createSession({
        sessionId: 'cold-store-sess',
        title: 'Cold Store Session',
        modelId: MODEL.id,
        harnessMode: 'pi-sovereign',
      });
      store.memoryStore.add('MEMORY.md', 'INITIAL_STORE_FACT');
      const decision = makeDecision();
      const preview = () => resolvePreviewPrompt({
        liveCache: store.promptCache,
        sessionId: session.sessionId,
        compileParams: {
          model: MODEL,
          decision,
          diy: DIY,
          conversationDate: '2026-12-25',
          capabilities: { platform: 'linux', workspaceRoot: '/repo' },
          memory: store.memoryStore.getState(),
        },
      });

      const first = preview();
      expect(first.fromCache).toBe(false);
      expect(first.prompt.combinedText).toContain('INITIAL_STORE_FACT');

      // Session update triggers ProductStore -> promptCache.invalidate(cleanId)
      store.memoryStore.add('MEMORY.md', 'AFTER_SESSION_UPDATE_FACT');
      store.updateSession(session.sessionId, { harnessMode: 'omo-guarded' });
      const afterSessionUpdate = preview();
      expect(afterSessionUpdate.fromCache).toBe(false);
      expect(afterSessionUpdate.prompt.combinedText).toContain('AFTER_SESSION_UPDATE_FACT');

      // Skill mutation triggers ProductStore -> promptCache.invalidateAll()
      store.memoryStore.add('USER.md', 'AFTER_SKILL_COMMIT_USER');
      store.createSkill({
        id: 'cold-preview-skill',
        name: 'Cold Preview Skill',
        summary: 'Triggers commitSkillList',
        content: 'Skill content',
      });
      const afterSkillCommit = preview();
      expect(afterSkillCommit.fromCache).toBe(false);
      expect(afterSkillCommit.prompt.combinedText).toContain('AFTER_SKILL_COMMIT_USER');
    } finally {
      store.close();
    }
  });
});

describe('resolvePreviewPrompt — active session frozen snapshot parity & explicit unfreezeSnapshots', () => {
  it('preserves frozen memory and runtime snapshots on invalidate: true and matches getOrCompileSessionPrompt without mutating liveCache', () => {
    const liveCache = new SessionPromptCache();
    const memoryStore = new DeclarativeMemoryStore({
      memoryEntries: ['EPOCH_1_FROZEN_MEMORY'],
      userEntries: ['EPOCH_1_FROZEN_USER'],
    });
    const baseDecision = makeDecision();
    baseDecision.executionPlane = 'phone-direct-api';

    const initialLive = liveCache.getOrCompile('active-sess', {
      model: MODEL,
      decision: baseDecision,
      diy: DIY,
      conversationDate: '2026-12-25',
      capabilities: { platform: 'android', workspaceRoot: '/repo', gitDirtyCount: 0 },
      memory: memoryStore.getState(),
    });
    expect(initialLive.fromCache).toBe(false);

    // Mutate memory and drift runtime capabilities mid-epoch
    memoryStore.add('MEMORY.md', 'MID_EPOCH_UNFROZEN_MEMORY');
    memoryStore.add('USER.md', 'MID_EPOCH_UNFROZEN_USER');
    const driftedDecision = makeDecision();
    driftedDecision.executionPlane = 'phone-direct-api';
    const driftedParams = {
      model: MODEL,
      decision: driftedDecision,
      diy: DIY,
      conversationDate: '2026-12-25',
      capabilities: { platform: 'android' as const, workspaceRoot: '/repo', gitDirtyCount: 7 },
      memory: memoryStore.getState(),
    };

    const previewInvalidated = resolvePreviewPrompt({
      liveCache,
      sessionId: 'active-sess',
      compileParams: driftedParams,
      invalidate: true,
    });
    expect(previewInvalidated.fromCache).toBe(false);
    expect(previewInvalidated.prompt.frozenMemorySnapshot).toEqual(initialLive.prompt.frozenMemorySnapshot);
    expect(previewInvalidated.prompt.frozenRuntimeSnapshot).toEqual(initialLive.prompt.frozenRuntimeSnapshot);
    expect(previewInvalidated.prompt.combinedText).toContain('EPOCH_1_FROZEN_MEMORY');
    expect(previewInvalidated.prompt.combinedText).toContain('EPOCH_1_FROZEN_USER');
    expect(previewInvalidated.prompt.combinedText).not.toContain('MID_EPOCH_UNFROZEN_MEMORY');
    expect(previewInvalidated.prompt.combinedText).not.toContain('MID_EPOCH_UNFROZEN_USER');
    expect(previewInvalidated.prompt.systemBlocks[2]).toContain('gitDirtyFiles=0');
    expect(previewInvalidated.prompt.systemBlocks[2]).not.toContain('gitDirtyFiles=7');

    // Explicit opt-in unfreezeSnapshots: true previews hypothetical next-epoch live memory & runtime
    const previewUnfrozen = resolvePreviewPrompt({
      liveCache,
      sessionId: 'active-sess',
      compileParams: driftedParams,
      unfreezeSnapshots: true,
    });
    expect(previewUnfrozen.fromCache).toBe(false);
    expect(previewUnfrozen.prompt.combinedText).toContain('MID_EPOCH_UNFROZEN_MEMORY');
    expect(previewUnfrozen.prompt.combinedText).toContain('MID_EPOCH_UNFROZEN_USER');
    expect(previewUnfrozen.prompt.systemBlocks[2]).toContain('gitDirtyFiles=7');

    // liveCache remains untouched and next live turn hits cache with original frozen snapshots
    const nextLive = liveCache.getOrCompile('active-sess', driftedParams);
    expect(nextLive.fromCache).toBe(true);
    expect(nextLive.prompt.frozenMemorySnapshot).toEqual(initialLive.prompt.frozenMemorySnapshot);
    expect(nextLive.prompt.frozenRuntimeSnapshot).toEqual(initialLive.prompt.frozenRuntimeSnapshot);
    expect(nextLive.prompt.combinedText).not.toContain('MID_EPOCH_UNFROZEN_MEMORY');
  });
});

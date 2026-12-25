import { describe, expect, it } from 'vitest';
import type { ModelDescriptor, OsmatDiyProfile, SessionTreeEntry } from '@osmat/protocol';
import {
  SessionPromptCache,
  analyzeTaskPrompt,
  initializeLoopToolSurface,
  peekSessionPromptCache,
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
  profileName: 'Preview',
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

describe('@osmat/harness — Branch Tool Surface & Read-Only Prompt Cache Preview (#85/#141)', () => {
  it('resolves branch-scoped tool surfaces and peeks/previews prompt cache without mutating live cache', () => {
    const decision = routeTaskAndModel(CLAUDE_MODEL, analyzeTaskPrompt('Inspect workspace'), DIY, 'pi-sovereign');
    const extraTools = [
      {
        name: 'bg_process',
        description: 'Manage background tasks',
        inputSchema: { type: 'object' as const, properties: { action: { type: 'string' } } },
      },
    ];

    const coldSurface = initializeLoopToolSurface({
      decision, surface: 'desktop', adbConnected: false, subagentDepth: 0, readonlySubagent: false,
      options: { tieredTools: true, extraTools },
    });
    expect(coldSurface.activeTools.map((t) => t.name)).toContain('tool_search');
    expect(coldSurface.activeTools.map((t) => t.name)).not.toContain('bg_process');
    expect(coldSurface.deferredToolPool.map((t) => t.name)).toContain('bg_process');

    const priorEntries: SessionTreeEntry[] = [
      { id: 'e1', parentId: null, timestamp: '2026-12-22T00:00:00Z', kind: 'user', title: 'User', content: 'Search tools', harnessMode: 'pi-sovereign' },
      {
        id: 'e2-main', parentId: 'e1', timestamp: '2026-12-22T00:00:01Z', kind: 'tool_result',
        title: 'tool_search', toolName: 'tool_search', harnessMode: 'pi-sovereign',
        content: JSON.stringify({ ok: true, activated: [{ name: 'bg_process' }, { name: 'grep_search' }] }),
      },
      {
        id: 'e2-sibling', parentId: 'e1', timestamp: '2026-12-22T00:00:02Z', kind: 'tool_result',
        title: 'tool_search', toolName: 'tool_search', harnessMode: 'pi-sovereign',
        content: JSON.stringify({ ok: true, activated: [{ name: 'glob_files' }] }),
      },
    ];

    const mainBranchSurface = initializeLoopToolSurface({
      decision, surface: 'desktop', adbConnected: false, subagentDepth: 0, readonlySubagent: false,
      options: { tieredTools: true, extraTools, priorEntries, activeLeafId: 'e2-main' },
    });
    expect(mainBranchSurface.activeTools.map((t) => t.name)).toContain('bg_process');
    expect(mainBranchSurface.activeTools.map((t) => t.name)).toContain('grep_search');
    expect(mainBranchSurface.activeTools.map((t) => t.name)).not.toContain('glob_files');

    const legacySurface = initializeLoopToolSurface({
      decision, surface: 'desktop', adbConnected: false, subagentDepth: 0, readonlySubagent: false,
      options: { tieredTools: true, extraTools, priorEntries },
    });
    expect(legacySurface.activeTools.map((t) => t.name)).toContain('glob_files');
    expect(legacySurface.activeTools.map((t) => t.name)).not.toContain('bg_process');

    const cache = new SessionPromptCache();
    const baseParams = {
      model: CLAUDE_MODEL, decision, diy: DIY, strengthProfile: 'strong-pi' as const,
      capabilities: { platform: 'linux' as const, workspaceRoot: '/tmp/ws', gitDirtyCount: 1 },
      activeToolNames: mainBranchSurface.activeTools.map((t) => t.name),
    };

    const coldPreview = previewSessionPrompt(cache, 'sess-ro', baseParams);
    expect(coldPreview.fromCache).toBe(false);
    expect(cache.has('sess-ro')).toBe(false);

    const live = cache.getOrCompile('sess-ro', baseParams);
    expect(live.fromCache).toBe(false);
    const peekHit = peekSessionPromptCache(cache, 'sess-ro', baseParams);
    expect(peekHit.fromCache).toBe(true);
    expect(peekHit.prompt?.configurationHash).toBe(live.prompt.configurationHash);

    // gitDirtyCount is epoch-frozen and excluded from configurationHash; gitBranch still changes the hash
    const dirtyPeek = peekSessionPromptCache(cache, 'sess-ro', {
      ...baseParams,
      capabilities: { ...baseParams.capabilities, gitDirtyCount: 5 },
    });
    expect(dirtyPeek.fromCache).toBe(true);
    expect(dirtyPeek.prompt?.configurationHash).toBe(live.prompt.configurationHash);
    const branchPeek = peekSessionPromptCache(cache, 'sess-ro', {
      ...baseParams,
      capabilities: { ...baseParams.capabilities, gitBranch: 'feature/cache-check' },
    });
    expect(branchPeek.fromCache).toBe(false);

    const overrideDecision = routeTaskAndModel(CLAUDE_MODEL, analyzeTaskPrompt('Inspect workspace'), DIY, 'omo-guarded');
    const overridePreview = previewSessionPrompt(cache, 'sess-ro', {
      ...baseParams, decision: overrideDecision, strengthProfile: 'weak-omo',
    });
    expect(overridePreview.fromCache).toBe(false);
    expect(overridePreview.prompt.cachePrefixPreserved).toBe(false);
    expect(cache.get('sess-ro')?.configurationHash).toBe(live.prompt.configurationHash);

    // invalidateAll() clears entries while preserving lastPrefixHashes for cachePrefixPreserved accuracy
    const priorPrefix = cache.getLastPrefixHash('sess-ro');
    cache.invalidateAll();
    expect(cache.has('sess-ro')).toBe(false);
    expect(cache.getLastPrefixHash('sess-ro')).toBe(priorPrefix);
    const afterInv = cache.getOrCompile('sess-ro', baseParams);
    expect(afterInv.fromCache).toBe(false);
    expect(afterInv.prompt.cachePrefixPreserved).toBe(true);
  });
});

import { describe, expect, it } from 'vitest';
import type { ModelDescriptor, OsmatDiyProfile, WireTokenUsage } from '@osmat/protocol';
import {
  analyzeTaskPrompt,
  buildHarnessToolSchemas,
  compileThreeTierSystemPrompt,
  estimateToolSchemasTokens,
  routeTaskAndModel,
} from '../src/index.js';
import { contextMeter, prepareCheckpoint } from '../src/agent-context.js';

const CLAUDE_MODEL: ModelDescriptor = {
  id: 'claude-sonnet-4.6',
  displayName: 'Claude Sonnet 4.6',
  provider: 'anthropic',
  tier: 'frontier',
  tierScore: 96,
  tierReasons: ['frontier tool use'],
  contextWindow: 200_000,
  maxOutputTokens: 16_384,
  reasoning: true,
  supportedEfforts: ['low', 'medium', 'high'],
  modalities: { input: ['text', 'image', 'pdf'], output: ['text'] },
  preferredWireApi: 'anthropic-messages',
};

function makeDiy(overrides?: Partial<OsmatDiyProfile>): OsmatDiyProfile {
  return {
    profileName: 'Osmat v2 Test',
    selfHostedSiteUrl: 'https://osmat.example.internal',
    defaultExecutionPlane: 'hybrid-auto',
    defaultHarnessMode: 'auto',
    liveApiEndpoint: 'http://127.0.0.1:3425/v1',
    liveApiKey: 'test-key',
    compactionThresholdPct: 78,
    enableModelSelfCompaction: true,
    enableHashlineOnWeakModels: true,
    customSystemPreamble: 'Follow strict UTF-8 LF rules.',
    tierOverrides: {},
    forcedGuards: [],
    enabledPlugins: ['magpie'],
    ...overrides,
  };
}

describe('@osmat/harness — Tool Schema Token Metering', () => {
  it('populates CompiledSystemPrompt.toolSchemaTokens without altering 3-layer totalTokens', () => {
    const decision = routeTaskAndModel(CLAUDE_MODEL, analyzeTaskPrompt('inspect workspace', 'desktop'), makeDiy(), 'pi-sovereign');
    const tieredTools = buildHarnessToolSchemas(decision, { tiered: true, surface: 'desktop' });
    const fullTools = buildHarnessToolSchemas(decision, { tiered: false, surface: 'desktop' });

    const tieredPrompt = compileThreeTierSystemPrompt({
      model: CLAUDE_MODEL,
      decision,
      toolSchemas: tieredTools,
      activeToolNames: tieredTools.map((t) => t.name),
    });
    const fullPrompt = compileThreeTierSystemPrompt({
      model: CLAUDE_MODEL,
      decision,
      toolSchemas: fullTools,
      activeToolNames: fullTools.map((t) => t.name),
    });

    expect(tieredPrompt.toolSchemaTokens).toBe(estimateToolSchemasTokens(tieredTools));
    expect(fullPrompt.toolSchemaTokens).toBe(estimateToolSchemasTokens(fullTools));
    expect(fullPrompt.toolSchemaTokens!).toBeGreaterThan(tieredPrompt.toolSchemaTokens!);
    expect(tieredPrompt.totalTokens).toBe(tieredPrompt.layers.reduce((sum, l) => sum + l.tokenEstimate, 0));
  });

  it('keeps contextMeter and prepareCheckpoint aligned on estimateToolSchemasTokens', () => {
    const decision = routeTaskAndModel(CLAUDE_MODEL, analyzeTaskPrompt('inspect', 'desktop'), makeDiy(), 'pi-sovereign');
    const tools = buildHarnessToolSchemas(decision, { tiered: true, surface: 'desktop' });
    const expectedSchemaTokens = estimateToolSchemasTokens(tools);
    const usage: WireTokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

    const meterWithoutTools = contextMeter(['sys'], [], [{ role: 'user', content: 'hi' }], 200_000, usage, 'anthropic-messages');
    const meterWithTools = contextMeter(['sys'], tools, [{ role: 'user', content: 'hi' }], 200_000, usage, 'anthropic-messages');
    expect(meterWithTools.estimatedTokens - meterWithoutTools.estimatedTokens).toBe(expectedSchemaTokens);

    const cpArgs = {
      request: { trigger: 'manual' as const, summary: 's', goal: 'g', keepRecentTurns: 1 },
      entries: [
        {
          id: 'u1',
          parentId: null,
          timestamp: '2026-12-24T00:00:00Z',
          kind: 'user' as const,
          harnessMode: 'pi-sovereign' as const,
          content: 'hi',
        },
      ],
      leaf: 'u1',
      messages: [{ role: 'user' as const, content: 'hi' }],
      system: ['sys'],
      protocol: 'anthropic-messages' as const,
      currentPromptId: 'u1',
      currentPrompt: 'hi',
      readFiles: new Set<string>(),
      modifiedFiles: [],
      todos: [],
      constraints: [],
    };

    const cpWithoutTools = prepareCheckpoint(cpArgs);
    const cpWithTools = prepareCheckpoint({ ...cpArgs, tools });
    expect(cpWithoutTools.compaction.toolSchemaTokens).toBe(0);
    expect(cpWithTools.compaction.toolSchemaTokens).toBe(expectedSchemaTokens);
    expect(cpWithTools.compaction.tokensBefore - cpWithoutTools.compaction.tokensBefore).toBe(expectedSchemaTokens);
    expect(cpWithTools.compaction.tokensAfter - cpWithoutTools.compaction.tokensAfter).toBe(expectedSchemaTokens);
  });
});

import { describe, expect, it } from 'vitest';
import type {
  ModelDescriptor,
  OsmatDiyProfile,
  SessionTreeEntry,
} from '@osmat/protocol';
import {
  analyzeTaskPrompt,
  routeTaskAndModel,
} from '../src/index.js';
import { initializeLoopToolSurface } from '../src/agent-loop-tool-surface.js';

const FRONTIER_MODEL: ModelDescriptor = {
  id: 'claude-opus-4.6',
  displayName: 'Claude Opus 4.6',
  provider: 'anthropic',
  tier: 'frontier',
  tierScore: 97,
  tierReasons: ['frontier'],
  contextWindow: 200_000,
  maxOutputTokens: 16_384,
  reasoning: true,
  supportedEfforts: ['low', 'medium', 'high'],
  modalities: { input: ['text', 'image'], output: ['text'] },
  preferredWireApi: 'anthropic-messages',
};

function makeDiy(): OsmatDiyProfile {
  return {
    profileName: 'Web Search Mode Test',
    selfHostedSiteUrl: 'https://osmat.example.internal',
    defaultExecutionPlane: 'hybrid-auto',
    defaultHarnessMode: 'auto',
    liveApiEndpoint: '',
    liveApiKey: '',
    compactionThresholdPct: 78,
    enableModelSelfCompaction: true,
    enableHashlineOnWeakModels: true,
    customSystemPreamble: '',
    tierOverrides: {},
    forcedGuards: [],
    enabledPlugins: [],
  };
}

describe('@osmat/harness — initializeLoopToolSurface webSearchMode', () => {
  const decision = routeTaskAndModel(
    FRONTIER_MODEL,
    analyzeTaskPrompt('帮我查一下今天的最新文档', 'desktop'),
    makeDiy(),
    'pi-sovereign',
  );

  it('excludes web_search from activeTools, deferredToolPool, and prior delta replay when webSearchMode is off', () => {
    const priorEntries: SessionTreeEntry[] = [
      {
        id: 'e-1',
        parentId: null,
        timestamp: '2026-12-28T00:00:00.000Z',
        kind: 'system_delta',
        harnessMode: 'pi-sovereign',
        content: 'Activated web_search',
        systemDelta: {
          toolSurfaceMode: 'tiered',
          activatedTools: ['web_search'],
        },
      },
    ];

    const res = initializeLoopToolSurface({
      options: { webSearchMode: 'off', priorEntries, activeLeafId: 'e-1' },
      decision,
      surface: 'desktop',
      adbConnected: false,
      subagentDepth: 0,
      readonlySubagent: false,
    });

    expect(res.activeTools.some((t) => t.name === 'web_search')).toBe(false);
    expect(res.deferredToolPool.some((t) => t.name === 'web_search')).toBe(false);
    expect(res.toolSchemaMap.has('web_search')).toBe(false);
  });

  it('keeps web_search in deferredToolPool on turn 1 in pi-sovereign tiered mode when webSearchMode is auto', () => {
    const res = initializeLoopToolSurface({
      options: { webSearchMode: 'auto' },
      decision,
      surface: 'desktop',
      adbConnected: false,
      subagentDepth: 0,
      readonlySubagent: false,
    });

    expect(res.toolSurfaceMode).toBe('tiered');
    expect(res.activeTools.some((t) => t.name === 'web_search')).toBe(false);
    expect(res.deferredToolPool.some((t) => t.name === 'web_search')).toBe(true);
  });

  it('promotes web_search into activeTools on turn 1 when webSearchMode is on in pi-sovereign tiered mode', () => {
    const res = initializeLoopToolSurface({
      options: { webSearchMode: 'on' },
      decision,
      surface: 'desktop',
      adbConnected: false,
      subagentDepth: 0,
      readonlySubagent: false,
    });

    expect(res.toolSurfaceMode).toBe('tiered');
    expect(res.activeTools.some((t) => t.name === 'web_search')).toBe(true);
    expect(res.deferredToolPool.some((t) => t.name === 'web_search')).toBe(false);
    expect(res.toolSchemaMap.has('web_search')).toBe(true);
  });

  it('promotes web_search into activeTools on turn 1 when webSearchMode is on in plan mode', () => {
    const res = initializeLoopToolSurface({
      options: { webSearchMode: 'on' },
      decision,
      surface: 'desktop',
      adbConnected: false,
      subagentDepth: 0,
      readonlySubagent: false,
      permissionPolicy: 'plan',
    });

    expect(res.activeTools.some((t) => t.name === 'web_search')).toBe(true);
    expect(res.toolSchemaMap.has('web_search')).toBe(true);
  });
});

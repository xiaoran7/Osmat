/**
 * Regression tests for preserving `registeredTools` and filtered `deferredToolNames`
 * when lean `prompt_compiled` SSE events arrive in `createRunStreamEventProcessor`.
 * Author: Tanner
 */
import type { CompiledSystemPrompt, PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';
import { describe, expect, it, vi } from 'vitest';
import { createRunStreamEventProcessor } from '../src/state/productRunStreamProcessor';
import type { ActiveStreamingRun } from '../src/types/product';

function makeBasePrompt(overrides: Partial<CompiledSystemPrompt> = {}): CompiledSystemPrompt {
  return {
    layers: [{ id: 'core', title: 'Core', tier: 'static_prefix', tokens: 120, content: 'core' }],
    combinedText: 'core',
    systemBlocks: ['core'],
    totalTokens: 120,
    stablePrefixHash: 'hash-1',
    cachePrefixPreserved: true,
    compiledAt: '2026-12-24T00:00:00.000Z',
    activeSkillIds: [],
    activeToolNames: ['read_file', 'tool_search'],
    ...overrides,
  };
}

function createProcessorHarness(initialPrompt: CompiledSystemPrompt | null) {
  let compiledPrompt: CompiledSystemPrompt | null = initialPrompt;
  const setCompiledPrompt = vi.fn(
    (next: CompiledSystemPrompt | null | ((prev: CompiledSystemPrompt | null) => CompiledSystemPrompt | null)) => {
      compiledPrompt = typeof next === 'function' ? next(compiledPrompt) : next;
    },
  );

  const session: PersistentChatSession = {
    sessionId: 'sess-prompt-meta',
    title: 'Prompt Meta Session',
    pinned: false,
    archived: false,
    workspaceLabel: 'ws',
    modelId: 'anthropic/claude-opus-4-6',
    harnessMode: 'pi-sovereign',
    executionPlane: 'cloud-hub',
    createdAt: '2026-12-24T00:00:00.000Z',
    updatedAt: '2026-12-24T00:00:00.000Z',
    entries: [],
    todos: [],
  };

  const processor = createRunStreamEventProcessor(
    {
      liveEntriesRef: { current: [] as SessionTreeEntry[] },
      sessionsRef: { current: [session] },
      streamingRunRef: { current: null as ActiveStreamingRun | null },
      runEpochRef: { current: 1 },
      manualAbortedRef: { current: false },
      deletedSessionIdsRef: { current: new Set<string>() },
      setSessions: vi.fn(),
      setStreamingRun: vi.fn(),
      setLastRunAborted: vi.fn(),
      setCheckpoints: vi.fn(),
      setCompiledPrompt,
      setPendingApproval: vi.fn(),
      pushToast: vi.fn(),
    },
    {
      sid: session.sessionId,
      initialRunId: 'run-1',
      myEpoch: 1,
      initialModel: session.modelId,
      initialMode: 'pi-sovereign',
      initialEntries: [],
    },
  );

  return {
    processor,
    setCompiledPrompt,
    getCompiledPrompt: () => compiledPrompt,
  };
}

describe('productRunStreamProcessor — prompt_compiled metadata preservation', () => {
  it('preserves registeredTools and filters deferredToolNames against activeToolNames on lean prompt_compiled SSE events', () => {
    const initialRegisteredTools = [
      { name: 'read_file', description: 'Read workspace file' },
      { name: 'tool_search', description: 'Search deferred tools' },
      { name: 'local_mcp', description: 'Invoke local MCP server' },
      { name: 'bg_process', description: 'Manage background shell tasks' },
    ];
    const initialPrompt = makeBasePrompt({
      activeToolNames: ['read_file', 'tool_search'],
      deferredToolNames: ['local_mcp', 'bg_process'],
      registeredTools: initialRegisteredTools,
    });

    const { processor, getCompiledPrompt } = createProcessorHarness(initialPrompt);

    // Lean SSE payload omits registeredTools and deferredToolNames, and reflects newly activated local_mcp.
    const leanEventPrompt = makeBasePrompt({
      combinedText: 'updated-layers',
      totalTokens: 180,
      stablePrefixHash: 'hash-2',
      compiledAt: '2026-12-24T00:01:00.000Z',
      activeToolNames: ['read_file', 'tool_search', 'local_mcp'],
    });

    processor.handleEvent({
      type: 'prompt_compiled',
      runId: 'run-1',
      prompt: leanEventPrompt,
    });

    const updated = getCompiledPrompt();
    expect(updated?.combinedText).toBe('updated-layers');
    expect(updated?.totalTokens).toBe(180);
    expect(updated?.activeToolNames).toEqual(['read_file', 'tool_search', 'local_mcp']);
    expect(updated?.registeredTools).toEqual(initialRegisteredTools);
    expect(updated?.deferredToolNames).toEqual(['bg_process']);
  });

  it('respects explicit registeredTools and deferredToolNames when provided in ev.prompt and handles null previous state', () => {
    const { processor, getCompiledPrompt } = createProcessorHarness(null);

    const firstLean = makeBasePrompt({ activeToolNames: ['read_file'] });
    processor.handleEvent({ type: 'prompt_compiled', runId: 'run-1', prompt: firstLean });
    expect(getCompiledPrompt()).toBe(firstLean);

    const explicitPrompt = makeBasePrompt({
      activeToolNames: ['read_file', 'bg_process'],
      deferredToolNames: [],
      registeredTools: [
        { name: 'read_file', description: 'Read workspace file' },
        { name: 'bg_process', description: 'Manage background shell tasks' },
      ],
    });
    processor.handleEvent({ type: 'prompt_compiled', runId: 'run-1', prompt: explicitPrompt });
    expect(getCompiledPrompt()?.deferredToolNames).toEqual([]);
    expect(getCompiledPrompt()?.registeredTools).toEqual(explicitPrompt.registeredTools);
  });
});

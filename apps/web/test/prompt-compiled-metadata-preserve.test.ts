/**
 * Regression tests for scope-safe preservation of `registeredTools` and filtered
 * `deferredToolNames` when lean `prompt_compiled` SSE events arrive in
 * `createRunStreamEventProcessor`.
 * Author: Tanner
 */
import type { CompiledSystemPrompt, PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';
import { describe, expect, it, vi } from 'vitest';
import {
  buildCompiledPromptScopeKey,
  createRunStreamEventProcessor,
  tagCompiledPromptPreview,
  type CompiledPromptScope,
} from '../src/state/productRunStreamProcessor';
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

function makeSession(sessionId: string, overrides: Partial<PersistentChatSession> = {}): PersistentChatSession {
  return {
    sessionId,
    title: `Session ${sessionId}`,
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
    ...overrides,
  };
}

function createSharedPromptStore(initialPrompt: CompiledSystemPrompt | null = null) {
  let compiledPrompt: CompiledSystemPrompt | null = initialPrompt;
  const setCompiledPrompt = vi.fn(
    (next: CompiledSystemPrompt | null | ((prev: CompiledSystemPrompt | null) => CompiledSystemPrompt | null)) => {
      compiledPrompt = typeof next === 'function' ? next(compiledPrompt) : next;
    },
  );
  const runEpochRef = { current: 0 };
  const sessionsRef = { current: [] as PersistentChatSession[] };

  function startRunProcessor(opts: {
    session: PersistentChatSession;
    runId: string;
    scope?: CompiledPromptScope;
  }) {
    runEpochRef.current += 1;
    const myEpoch = runEpochRef.current;
    if (!sessionsRef.current.some((s) => s.sessionId === opts.session.sessionId)) {
      sessionsRef.current = [...sessionsRef.current, opts.session];
    }
    const scopeKey = opts.scope ? buildCompiledPromptScopeKey(opts.scope) : undefined;
    return createRunStreamEventProcessor(
      {
        liveEntriesRef: { current: [] as SessionTreeEntry[] },
        sessionsRef,
        streamingRunRef: { current: null as ActiveStreamingRun | null },
        runEpochRef,
        manualAbortedRef: { current: false },
        deletedSessionIdsRef: { current: new Set<string>() },
        setSessions: vi.fn(),
        setStreamingRun: vi.fn(),
        setLastRunAborted: vi.fn(),
        setCheckpoints: vi.fn(),
        setCompiledPrompt,
        setPendingApprovals: vi.fn(),
        pushToast: vi.fn(),
      },
      {
        sid: opts.session.sessionId,
        initialRunId: opts.runId,
        myEpoch,
        initialModel: opts.session.modelId,
        initialMode: opts.session.harnessMode === 'omo-guarded' ? 'omo-guarded' : 'pi-sovereign',
        initialEntries: [],
        promptScopeKey: scopeKey,
      },
    );
  }

  return {
    startRunProcessor,
    setCompiledPrompt,
    getCompiledPrompt: () => compiledPrompt,
  };
}

describe('productRunStreamProcessor — prompt_compiled metadata preservation & scope isolation', () => {
  it('preserves registeredTools and filters deferredToolNames across verified preview and same-run incremental events', () => {
    const scope: CompiledPromptScope = {
      sessionId: 'sess-prompt-meta',
      modelId: 'anthropic/claude-opus-4-6',
      strengthProfile: 'strong-pi',
      harnessMode: 'pi-sovereign',
      executionPlane: 'cloud-hub',
      workspacePath: '/workspace/app',
    };
    const initialRegisteredTools = [
      { name: 'read_file', description: 'Read workspace file' },
      { name: 'tool_search', description: 'Search deferred tools' },
      { name: 'local_mcp', description: 'Invoke local MCP server' },
      { name: 'bg_process', description: 'Manage background shell tasks' },
    ];
    const initialPrompt = tagCompiledPromptPreview(
      makeBasePrompt({
        stablePrefixHash: 'hash-same-scope',
        activeToolNames: ['read_file', 'tool_search'],
        deferredToolNames: ['local_mcp', 'bg_process'],
        registeredTools: initialRegisteredTools,
      }),
      scope,
    );

    const store = createSharedPromptStore(initialPrompt);
    const processor = store.startRunProcessor({
      session: makeSession('sess-prompt-meta'),
      runId: 'run-1',
      scope,
    });

    // First lean SSE event from the same verified preview scope preserves metadata.
    processor.handleEvent({
      type: 'prompt_compiled',
      runId: 'run-1',
      prompt: makeBasePrompt({
        combinedText: 'initial-run-layers',
        totalTokens: 150,
        stablePrefixHash: 'hash-same-scope',
        compiledAt: '2026-12-24T00:01:00.000Z',
        activeToolNames: ['read_file', 'tool_search'],
      }),
    });
    expect(store.getCompiledPrompt()?.registeredTools).toEqual(initialRegisteredTools);
    expect(store.getCompiledPrompt()?.deferredToolNames).toEqual(['local_mcp', 'bg_process']);

    // Second lean SSE event in the SAME run after tool_search activates local_mcp filters deferredToolNames.
    processor.handleEvent({
      type: 'prompt_compiled',
      runId: 'run-1',
      prompt: makeBasePrompt({
        combinedText: 'updated-layers',
        totalTokens: 180,
        stablePrefixHash: 'hash-same-scope',
        compiledAt: '2026-12-24T00:02:00.000Z',
        activeToolNames: ['read_file', 'tool_search', 'local_mcp'],
      }),
    });

    const updated = store.getCompiledPrompt();
    expect(updated?.combinedText).toBe('updated-layers');
    expect(updated?.totalTokens).toBe(180);
    expect(updated?.activeToolNames).toEqual(['read_file', 'tool_search', 'local_mcp']);
    expect(updated?.registeredTools).toEqual(initialRegisteredTools);
    expect(updated?.deferredToolNames).toEqual(['bg_process']);
  });

  it('does not leak tool catalog metadata across two consecutive runs with different tool catalogs', () => {
    const scopeA: CompiledPromptScope = {
      sessionId: 'sess-desktop',
      modelId: 'anthropic/claude-opus-4-6',
      strengthProfile: 'strong-pi',
      harnessMode: 'pi-sovereign',
      executionPlane: 'cloud-hub',
      workspacePath: '/workspace/desktop',
    };
    const scopeB: CompiledPromptScope = {
      sessionId: 'sess-mobile',
      modelId: 'openai/gpt-5.4-mini',
      strengthProfile: 'weak-omo',
      harnessMode: 'omo-guarded',
      executionPlane: 'phone-direct-api',
      workspacePath: '/workspace/mobile',
    };
    const catalogA = [
      { name: 'read_file', description: 'Read workspace file' },
      { name: 'tool_search', description: 'Search deferred tools' },
      { name: 'desktop_inspect', description: 'Inspect desktop UI tree' },
      { name: 'local_mcp', description: 'Invoke desktop MCP server' },
    ];

    const previewA = tagCompiledPromptPreview(
      makeBasePrompt({
        stablePrefixHash: 'hash-catalog-a',
        activeToolNames: ['read_file', 'tool_search'],
        deferredToolNames: ['desktop_inspect', 'local_mcp'],
        registeredTools: catalogA,
      }),
      scopeA,
    );
    const store = createSharedPromptStore(previewA);

    // Run 1 (Catalog A): lean initial event + incremental activation of local_mcp.
    const run1 = store.startRunProcessor({
      session: makeSession('sess-desktop'),
      runId: 'run-a-1',
      scope: scopeA,
    });
    run1.handleEvent({
      type: 'prompt_compiled',
      runId: 'run-a-1',
      prompt: makeBasePrompt({
        stablePrefixHash: 'hash-catalog-a',
        activeToolNames: ['read_file', 'tool_search', 'local_mcp'],
      }),
    });
    expect(store.getCompiledPrompt()?.registeredTools?.map((t) => t.name)).toContain('desktop_inspect');
    expect(store.getCompiledPrompt()?.deferredToolNames).toEqual(['desktop_inspect']);

    // Run 2 (Catalog B — different session/model/mode/plane): initial lean event must NOT inherit Catalog A.
    const run2 = store.startRunProcessor({
      session: makeSession('sess-mobile', {
        modelId: 'openai/gpt-5.4-mini',
        harnessMode: 'omo-guarded',
        executionPlane: 'phone-direct-api',
      }),
      runId: 'run-b-1',
      scope: scopeB,
    });
    const run2InitialLean = makeBasePrompt({
      stablePrefixHash: 'hash-catalog-b',
      activeToolNames: ['read_file', 'phone_screen_capture'],
    });
    run2.handleEvent({
      type: 'prompt_compiled',
      runId: 'run-b-1',
      prompt: run2InitialLean,
    });

    const afterRun2 = store.getCompiledPrompt();
    expect(afterRun2).toBe(run2InitialLean);
    expect(afterRun2?.registeredTools).toBeUndefined();
    expect(afterRun2?.deferredToolNames).toBeUndefined();

    // Even a subsequent run in the SAME session (run-a-2) must not blindly inherit run-a-1's catalog.
    const runPrevSameSession = store.startRunProcessor({
      session: makeSession('sess-desktop'),
      runId: 'run-a-prev',
      scope: scopeA,
    });
    runPrevSameSession.handleEvent({
      type: 'prompt_compiled',
      runId: 'run-a-prev',
      prompt: makeBasePrompt({
        stablePrefixHash: 'hash-catalog-a',
        activeToolNames: ['read_file'],
        registeredTools: catalogA,
        deferredToolNames: ['desktop_inspect'],
      }),
    });
    expect(store.getCompiledPrompt()?.registeredTools).toEqual(catalogA);

    const run3 = store.startRunProcessor({
      session: makeSession('sess-desktop'),
      runId: 'run-a-2',
      scope: scopeA,
    });
    const run3Lean = makeBasePrompt({
      stablePrefixHash: 'hash-catalog-a',
      activeToolNames: ['read_file'],
    });
    run3.handleEvent({
      type: 'prompt_compiled',
      runId: 'run-a-2',
      prompt: run3Lean,
    });
    expect(store.getCompiledPrompt()).toBe(run3Lean);
    expect(store.getCompiledPrompt()?.registeredTools).toBeUndefined();
    expect(store.getCompiledPrompt()?.deferredToolNames).toBeUndefined();
  });

  it('rejects preview metadata when scope, stablePrefixHash, or activeToolNames diverge, and handles untagged/null state', () => {
    const scopeA: CompiledPromptScope = {
      sessionId: 'sess-1',
      modelId: 'anthropic/claude-opus-4-6',
      strengthProfile: 'strong-pi',
      harnessMode: 'pi-sovereign',
      executionPlane: 'cloud-hub',
      workspacePath: '/workspace/a',
    };
    const scopeChangedMode: CompiledPromptScope = {
      ...scopeA,
      harnessMode: 'omo-guarded',
      strengthProfile: 'weak-omo',
    };
    const previewTools = [
      { name: 'read_file', description: 'Read workspace file' },
      { name: 'local_mcp', description: 'Invoke local MCP server' },
    ];

    // 1. Scope changed (e.g. model/mode/permission policy changed) -> do not inherit old preview metadata.
    const storeScopeMismatch = createSharedPromptStore(
      tagCompiledPromptPreview(
        makeBasePrompt({
          stablePrefixHash: 'hash-1',
          activeToolNames: ['read_file'],
          registeredTools: previewTools,
          deferredToolNames: ['local_mcp'],
        }),
        scopeA,
      ),
    );
    const procScopeMismatch = storeScopeMismatch.startRunProcessor({
      session: makeSession('sess-1', { harnessMode: 'omo-guarded' }),
      runId: 'run-scope-mismatch',
      scope: scopeChangedMode,
    });
    const leanAfterModeSwitch = makeBasePrompt({
      stablePrefixHash: 'hash-1',
      activeToolNames: ['read_file'],
    });
    procScopeMismatch.handleEvent({ type: 'prompt_compiled', runId: 'run-scope-mismatch', prompt: leanAfterModeSwitch });
    expect(storeScopeMismatch.getCompiledPrompt()).toBe(leanAfterModeSwitch);
    expect(storeScopeMismatch.getCompiledPrompt()?.registeredTools).toBeUndefined();
    expect(storeScopeMismatch.getCompiledPrompt()?.deferredToolNames).toBeUndefined();

    // 2. Same scope key, but next.activeToolNames contains a tool absent from prev.registeredTools -> reject stale catalog.
    const storeCatalogDrift = createSharedPromptStore(
      tagCompiledPromptPreview(
        makeBasePrompt({
          stablePrefixHash: 'hash-1',
          activeToolNames: ['read_file'],
          registeredTools: previewTools,
          deferredToolNames: ['local_mcp'],
        }),
        scopeA,
      ),
    );
    const procCatalogDrift = storeCatalogDrift.startRunProcessor({
      session: makeSession('sess-1'),
      runId: 'run-catalog-drift',
      scope: scopeA,
    });
    const leanWithNewTool = makeBasePrompt({
      stablePrefixHash: 'hash-1',
      activeToolNames: ['read_file', 'brand_new_mcp_tool'],
    });
    procCatalogDrift.handleEvent({ type: 'prompt_compiled', runId: 'run-catalog-drift', prompt: leanWithNewTool });
    expect(storeCatalogDrift.getCompiledPrompt()?.registeredTools).toBeUndefined();
    expect(storeCatalogDrift.getCompiledPrompt()?.deferredToolNames).toBeUndefined();

    // 3. Untagged previous prompt (unknown provenance) -> do not inherit metadata; explicit prompt inside run is preserved on next lean event.
    const storeUntagged = createSharedPromptStore(
      makeBasePrompt({
        stablePrefixHash: 'hash-1',
        activeToolNames: ['read_file'],
        registeredTools: previewTools,
        deferredToolNames: ['local_mcp'],
      }),
    );
    const procUntagged = storeUntagged.startRunProcessor({
      session: makeSession('sess-1'),
      runId: 'run-untagged',
      scope: scopeA,
    });
    const firstLean = makeBasePrompt({ stablePrefixHash: 'hash-1', activeToolNames: ['read_file'] });
    procUntagged.handleEvent({ type: 'prompt_compiled', runId: 'run-untagged', prompt: firstLean });
    expect(storeUntagged.getCompiledPrompt()).toBe(firstLean);
    expect(storeUntagged.getCompiledPrompt()?.registeredTools).toBeUndefined();

    const explicitPrompt = makeBasePrompt({
      stablePrefixHash: 'hash-1',
      activeToolNames: ['read_file'],
      deferredToolNames: ['bg_process'],
      registeredTools: [
        { name: 'read_file', description: 'Read workspace file' },
        { name: 'bg_process', description: 'Manage background shell tasks' },
      ],
    });
    procUntagged.handleEvent({ type: 'prompt_compiled', runId: 'run-untagged', prompt: explicitPrompt });
    expect(storeUntagged.getCompiledPrompt()?.registeredTools).toEqual(explicitPrompt.registeredTools);
    expect(storeUntagged.getCompiledPrompt()?.deferredToolNames).toEqual(['bg_process']);

    procUntagged.handleEvent({
      type: 'prompt_compiled',
      runId: 'run-untagged',
      prompt: makeBasePrompt({
        stablePrefixHash: 'hash-1',
        activeToolNames: ['read_file', 'bg_process'],
      }),
    });
    expect(storeUntagged.getCompiledPrompt()?.registeredTools).toEqual(explicitPrompt.registeredTools);
    expect(storeUntagged.getCompiledPrompt()?.deferredToolNames).toEqual([]);
  });
});

/**
 * Regression tests for `useCompiledPromptSync`:
 * - Cold-start debounced hydration once `bootstrapped` becomes true (with Prompts sidebar & Settings closed).
 * - Immediate stale `compiledPrompt` clearing and sequence invalidation on session switch / `resetCompiledPrompt`.
 * Author: Tanner
 */
import type { CompiledSystemPrompt, DeclarativeMemoryState, PersistentChatSession, ProductHostCapabilities, SessionTreeEntry } from '@osmat/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const stateSlots: unknown[] = [];
const refSlots: Array<{ current: unknown }> = [];
const callbackSlots: Array<{ fn: unknown; deps?: unknown[] }> = [];
const effectSlots: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }> = [];
let stateIdx = 0;
let refIdx = 0;
let callbackIdx = 0;
let effectIdx = 0;
let pendingEffects: Array<() => void> = [];

vi.mock('react', () => ({
  createContext: <T,>(initial: T) => ({ Provider: () => null, _currentValue: initial }),
  useState: <T,>(initial: T | (() => T)) => {
    const idx = stateIdx++;
    if (!(idx in stateSlots)) {
      stateSlots[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
    }
    const setState = (next: T | ((prev: T) => T)) => {
      stateSlots[idx] = typeof next === 'function' ? (next as (prev: T) => T)(stateSlots[idx] as T) : next;
    };
    return [stateSlots[idx] as T, setState] as const;
  },
  useRef: <T,>(initial: T) => {
    const idx = refIdx++;
    if (!refSlots[idx]) refSlots[idx] = { current: initial };
    return refSlots[idx] as { current: T };
  },
  useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) => {
    const idx = callbackIdx++;
    const prev = callbackSlots[idx];
    const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps![i]));
    if (changed) callbackSlots[idx] = { fn, deps };
    return callbackSlots[idx].fn as T;
  },
  useEffect: (fn: () => (() => void) | void, deps?: unknown[]) => {
    const idx = effectIdx++;
    const prev = effectSlots[idx];
    const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps![i]));
    if (changed) {
      pendingEffects.push(() => {
        prev?.cleanup?.();
        effectSlots[idx] = { deps, cleanup: fn() };
      });
    }
  },
}));

const compileProductPromptMock = vi.fn();
vi.mock('../src/state/productApiClient', () => ({
  compileProductPrompt: (...args: unknown[]) => compileProductPromptMock(...args),
}));

import { buildCompiledPromptScopeKey, createRunStreamEventProcessor } from '../src/state/productRunStreamProcessor';
import { useCompiledPromptSync, type UseCompiledPromptSyncParams } from '../src/state/useCompiledPromptSync';
import type { ActiveStreamingRun } from '../src/types/product';

function makePrompt(
  hash: string,
  totalTokens: number,
  toolSchemaTokens: number,
  activeToolNames: string[] = [],
): CompiledSystemPrompt {
  return {
    layers: [],
    combinedText: hash,
    systemBlocks: [],
    totalTokens,
    toolSchemaTokens,
    stablePrefixHash: hash,
    cachePrefixPreserved: true,
    compiledAt: '2026-12-24T00:00:00Z',
    activeSkillIds: [],
    activeToolNames,
  };
}

function makeBaseParams(overrides: Partial<UseCompiledPromptSyncParams> = {}): UseCompiledPromptSyncParams {
  const memory: DeclarativeMemoryState = {
    memoryEntries: [], userEntries: [], memoryChars: 0, memoryLimit: 2200, userChars: 0, userLimit: 1375, updatedAt: '',
  };
  const hostCapabilities: ProductHostCapabilities = { platform: 'browser', workspaceRoot: '/ws' };
  return {
    bootstrapped: false,
    activeSessionId: 'sess-a',
    activeLeafId: 'leaf-a1',
    sessionsRef: { current: [] },
    selectedModelId: 'anthropic/claude-opus-4-6',
    strengthProfile: 'auto',
    selectedWorkspacePath: '/ws',
    harnessMode: 'pi-sovereign',
    executionPlane: 'desktop-host',
    startInstruction: '',
    memory,
    skills: [],
    hostCapabilities,
    models: [],
    debounceMs: 50,
    ...overrides,
  };
}

function renderHook(params: UseCompiledPromptSyncParams) {
  stateIdx = 0;
  refIdx = 0;
  callbackIdx = 0;
  effectIdx = 0;
  pendingEffects = [];
  const res = useCompiledPromptSync(params);
  for (const run of pendingEffects) run();
  return res;
}

describe('useCompiledPromptSync', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    stateSlots.length = 0;
    refSlots.length = 0;
    callbackSlots.length = 0;
    for (const slot of effectSlots) slot?.cleanup?.();
    effectSlots.length = 0;
    compileProductPromptMock.mockReset();
  });

  afterEach(() => {
    for (const slot of effectSlots) slot?.cleanup?.();
    effectSlots.length = 0;
    vi.useRealTimers();
  });

  it('hydrates on cold start once bootstrapped and immediately clears stale prompt on session switch', async () => {
    const promptA = makePrompt('hash-a', 6804, 781);
    const promptB = makePrompt('hash-b', 259, 781);
    compileProductPromptMock.mockImplementation(async (req: { sessionId?: string }) =>
      req.sessionId === 'sess-b' ? promptB : promptA,
    );

    // Before bootstrap completes, no premature compile runs
    const base = makeBaseParams({ bootstrapped: false, activeSessionId: 'sess-a' });
    renderHook(base);
    await vi.advanceTimersByTimeAsync(100);
    expect(compileProductPromptMock).not.toHaveBeenCalled();

    // Cold start after bootstrap hydrates active session automatically
    renderHook({ ...base, bootstrapped: true });
    await vi.advanceTimersByTimeAsync(60);
    expect(compileProductPromptMock).toHaveBeenCalledTimes(1);
    expect(renderHook({ ...base, bootstrapped: true }).compiledPrompt?.stablePrefixHash).toBe('hash-a');

    // Switching to sess-b immediately clears sess-a's prompt before sess-b finishes compiling
    const pendingB = Promise.withResolvers<CompiledSystemPrompt>();
    compileProductPromptMock.mockReturnValueOnce(pendingB.promise);
    renderHook({ ...base, bootstrapped: true, activeSessionId: 'sess-b', activeLeafId: 'leaf-b1' });
    expect(renderHook({ ...base, bootstrapped: true, activeSessionId: 'sess-b', activeLeafId: 'leaf-b1' }).compiledPrompt).toBeNull();

    await vi.advanceTimersByTimeAsync(60);
    pendingB.resolve(promptB);
    await Promise.resolve();
    expect(renderHook({ ...base, bootstrapped: true, activeSessionId: 'sess-b', activeLeafId: 'leaf-b1' }).compiledPrompt?.stablePrefixHash).toBe('hash-b');
  });

  it('keeps paged history cold until requested, then follows branch and session changes', async () => {
    compileProductPromptMock.mockResolvedValue(makePrompt('preview', 6804, 781));
    const base = makeBaseParams({ bootstrapped: true });
    const paged = { ...base, activeSessionId: 'long', deferInitialPreview: true };
    renderHook(base);
    renderHook(paged);
    await vi.advanceTimersByTimeAsync(1000);
    expect(compileProductPromptMock).not.toHaveBeenCalled();

    await renderHook(paged).refreshCompiledPrompt();
    expect(renderHook(paged).compiledPrompt?.stablePrefixHash).toBe('preview');
    renderHook({ ...paged, activeLeafId: 'another-leaf' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(compileProductPromptMock).toHaveBeenCalledTimes(2);
    renderHook({ ...paged, activeSessionId: 'another-long' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(compileProductPromptMock).toHaveBeenCalledTimes(2);
    renderHook(base);
    await vi.advanceTimersByTimeAsync(1000);
    expect(compileProductPromptMock).toHaveBeenCalledTimes(3);
  });

  it('drops stale in-flight compile results after resetCompiledPrompt (e.g. gateway URL change)', async () => {
    const stale = Promise.withResolvers<CompiledSystemPrompt>();
    compileProductPromptMock.mockReturnValueOnce(stale.promise);

    const base = makeBaseParams({ bootstrapped: true, activeSessionId: 'sess-a' });
    const hook = renderHook(base);
    const inFlight = hook.refreshCompiledPrompt(false);
    hook.resetCompiledPrompt();

    stale.resolve(makePrompt('stale-gateway', 4000, 781));
    await inFlight;
    expect(renderHook(base).compiledPrompt).toBeNull();
  });

  it('pauses debounced preview while active session is running and triggers a debounced refresh after run ends', async () => {
    const initialPreview = makePrompt('preview-1', 1200, 300, ['read_file']);
    const liveRunPrompt = makePrompt('run-1', 3450, 900, ['read_file', 'tool_search', 'local_mcp']);
    const postRunPreview: CompiledSystemPrompt = {
      ...makePrompt('run-1', 3450, 900, ['read_file', 'tool_search', 'local_mcp']),
      deferredToolNames: ['bg_process'],
      registeredTools: [
        { name: 'read_file', description: 'Read file' },
        { name: 'tool_search', description: 'Search deferred tools' },
        { name: 'local_mcp', description: 'Invoke local MCP server' },
        { name: 'bg_process', description: 'Manage background tasks' },
      ],
    };
    compileProductPromptMock
      .mockResolvedValueOnce(initialPreview)
      .mockResolvedValueOnce(postRunPreview);

    const base = makeBaseParams({ bootstrapped: true, activeSessionId: 'sess-a', activeLeafId: 'leaf-1', isActiveSessionRunning: false });
    renderHook(base);
    await vi.advanceTimersByTimeAsync(60);
    expect(compileProductPromptMock).toHaveBeenCalledTimes(1);
    expect(renderHook(base).compiledPrompt?.totalTokens).toBe(1200);

    // Run starts on active session and emits live prompt_compiled event
    const runningParams = { ...base, isActiveSessionRunning: true };
    const runningHook = renderHook(runningParams);
    const activeSessionIdRef = { current: 'sess-a' };
    const runEpochRef = { current: 1 };
    const processor = createRunStreamEventProcessor(
      {
        activeSessionIdRef,
        promptCompileSeqRef: runningHook.promptCompileSeqRef,
        liveEntriesRef: { current: [] as SessionTreeEntry[] },
        sessionsRef: { current: [] as PersistentChatSession[] },
        streamingRunRef: { current: null as ActiveStreamingRun | null },
        runEpochRef,
        manualAbortedRef: { current: false },
        deletedSessionIdsRef: { current: new Set<string>() },
        setSessions: vi.fn(),
        setStreamingRun: vi.fn(),
        setLastRunAborted: vi.fn(),
        setCheckpoints: vi.fn(),
        setCompiledPrompt: runningHook.setCompiledPrompt,
        setPendingApprovals: vi.fn(),
        pushToast: vi.fn(),
      },
      {
        sid: 'sess-a',
        initialRunId: 'run-1',
        myEpoch: 1,
        initialModel: base.selectedModelId,
        initialMode: 'pi-sovereign',
        initialEntries: [],
      },
    );

    const seqBefore = runningHook.promptCompileSeqRef.current;
    processor.handleEvent({ type: 'prompt_compiled', runId: 'run-1', prompt: liveRunPrompt });
    expect(runningHook.promptCompileSeqRef.current).toBe(seqBefore + 1);

    // Streaming entries repeatedly advance activeLeafId during the run
    for (const leaf of ['leaf-2', 'leaf-3', 'leaf-4']) {
      renderHook({ ...runningParams, activeLeafId: leaf });
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(compileProductPromptMock).toHaveBeenCalledTimes(1);
    const duringRun = renderHook({ ...runningParams, activeLeafId: 'leaf-4' }).compiledPrompt;
    expect(duringRun?.totalTokens).toBe(3450);
    expect(duringRun?.activeToolNames).toEqual(['read_file', 'tool_search', 'local_mcp']);

    // Run finishes (isActiveSessionRunning -> false): live snapshot is kept immediately, then debounced refresh re-hydrates metadata
    const afterRunParams = { ...base, activeLeafId: 'leaf-4', isActiveSessionRunning: false };
    expect(renderHook(afterRunParams).compiledPrompt?.totalTokens).toBe(3450);
    expect(compileProductPromptMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60);
    expect(compileProductPromptMock).toHaveBeenCalledTimes(2);
    const refreshed = renderHook(afterRunParams).compiledPrompt;
    expect(refreshed?.totalTokens).toBe(3450);
    expect(refreshed?.registeredTools?.map((t) => t.name)).toContain('local_mcp');
    expect(refreshed?.deferredToolNames).toEqual(['bg_process']);
  });

  it('drops in-flight preview responses during run and after promptCompileSeqRef bump, while ignoring background session events', async () => {
    const staleWhileRunning = Promise.withResolvers<CompiledSystemPrompt>();
    const staleAfterRun = Promise.withResolvers<CompiledSystemPrompt>();
    const liveRunPrompt = makePrompt('run-live', 3450, 900, ['read_file', 'tool_search', 'local_mcp']);

    const base = makeBaseParams({ bootstrapped: true, activeSessionId: 'sess-a', activeLeafId: 'leaf-1', isActiveSessionRunning: false });
    const idleHook = renderHook(base);

    // 1. Pre-run armed debounce timer is cancelled/skipped if session starts running before debounce fires
    renderHook({ ...base, isActiveSessionRunning: true });
    await vi.advanceTimersByTimeAsync(100);
    expect(compileProductPromptMock).not.toHaveBeenCalled();

    // 2. Pre-run in-flight preview resolving while running is dropped by running-state ref guard
    compileProductPromptMock.mockReturnValueOnce(staleWhileRunning.promise);
    renderHook({ ...base, isActiveSessionRunning: false });
    const inFlight1 = idleHook.refreshCompiledPrompt(false);
    renderHook({ ...base, isActiveSessionRunning: true });
    staleWhileRunning.resolve(makePrompt('stale-during-run', 1200, 300, ['read_file']));
    await inFlight1;
    expect(renderHook({ ...base, isActiveSessionRunning: true }).compiledPrompt).toBeNull();

    // 3. In-flight preview invalidated by active-session prompt_compiled stays dropped even after run ends
    compileProductPromptMock.mockReturnValueOnce(staleAfterRun.promise);
    const inFlight2 = renderHook({ ...base, isActiveSessionRunning: false }).refreshCompiledPrompt(false);
    const runningHook = renderHook({ ...base, isActiveSessionRunning: true });
    const activeSessionIdRef = { current: 'sess-a' };
    const runEpochRef = { current: 1 };
    const makeProc = (sid: string, runId: string) =>
      createRunStreamEventProcessor(
        {
          activeSessionIdRef,
          promptCompileSeqRef: runningHook.promptCompileSeqRef,
          liveEntriesRef: { current: [] as SessionTreeEntry[] },
          sessionsRef: { current: [] as PersistentChatSession[] },
          streamingRunRef: { current: null as ActiveStreamingRun | null },
          runEpochRef,
          manualAbortedRef: { current: false },
          deletedSessionIdsRef: { current: new Set<string>() },
          setSessions: vi.fn(),
          setStreamingRun: vi.fn(),
          setLastRunAborted: vi.fn(),
          setCheckpoints: vi.fn(),
          setCompiledPrompt: runningHook.setCompiledPrompt,
          setPendingApprovals: vi.fn(),
          pushToast: vi.fn(),
        },
        {
          sid,
          initialRunId: runId,
          myEpoch: 1,
          initialModel: base.selectedModelId,
          initialMode: 'pi-sovereign',
          initialEntries: [],
        },
      );

    makeProc('sess-a', 'run-active').handleEvent({ type: 'prompt_compiled', runId: 'run-active', prompt: liveRunPrompt });
    const seqAfterActive = runningHook.promptCompileSeqRef.current;

    // Background session prompt_compiled must NOT bump active session's promptCompileSeqRef
    makeProc('sess-bg', 'run-bg').handleEvent({
      type: 'prompt_compiled',
      runId: 'run-bg',
      prompt: makePrompt('bg-run', 999, 100, ['bg_tool']),
    });
    expect(runningHook.promptCompileSeqRef.current).toBe(seqAfterActive);

    // Run ends, then ancient pre-run preview finally resolves -> still dropped by bumped seq
    renderHook({ ...base, isActiveSessionRunning: false });
    staleAfterRun.resolve(makePrompt('stale-after-run', 1200, 300, ['read_file']));
    await inFlight2;
    expect(renderHook({ ...base, isActiveSessionRunning: false }).compiledPrompt?.totalTokens).toBe(3450);
  });

  it('continues refreshing previews in idle state on branch switch, config change, and explicit refreshCompiledPrompt(true)', async () => {
    const branchPrompt = makePrompt('branch-2', 2100, 400, ['read_file', 'grep']);
    const modelPrompt = makePrompt('model-2', 2400, 500, ['read_file', 'grep']);
    const forcedPrompt = makePrompt('forced-refresh', 2600, 600, ['read_file', 'grep', 'shell']);
    compileProductPromptMock
      .mockResolvedValueOnce(branchPrompt)
      .mockResolvedValueOnce(modelPrompt)
      .mockResolvedValueOnce(forcedPrompt);

    const base = makeBaseParams({ bootstrapped: true, activeSessionId: 'sess-a', activeLeafId: 'leaf-1', isActiveSessionRunning: true });
    renderHook(base);
    await vi.advanceTimersByTimeAsync(100);
    expect(compileProductPromptMock).not.toHaveBeenCalled();

    // Idle branch switch refreshes preview
    const idleAfterBranch = { ...base, isActiveSessionRunning: false, activeLeafId: 'leaf-branch-2' };
    renderHook(idleAfterBranch);
    await vi.advanceTimersByTimeAsync(60);
    expect(compileProductPromptMock).toHaveBeenCalledTimes(1);
    expect(renderHook(idleAfterBranch).compiledPrompt?.stablePrefixHash).toBe('branch-2');

    // Idle model change refreshes preview
    const idleAfterModel = { ...idleAfterBranch, selectedModelId: 'openai/gpt-5.4' };
    renderHook(idleAfterModel);
    await vi.advanceTimersByTimeAsync(60);
    expect(compileProductPromptMock).toHaveBeenCalledTimes(2);
    expect(renderHook(idleAfterModel).compiledPrompt?.stablePrefixHash).toBe('model-2');

    // Explicit refreshCompiledPrompt(true) refreshes immediately
    const hook = renderHook(idleAfterModel);
    await hook.refreshCompiledPrompt(true);
    expect(compileProductPromptMock).toHaveBeenCalledTimes(3);
    expect(compileProductPromptMock.mock.calls[2]?.[0]).toMatchObject({ invalidate: true });
    expect(renderHook(idleAfterModel).compiledPrompt?.stablePrefixHash).toBe('forced-refresh');
  });

  it('forwards permissionPolicy, re-fetches on Plan Mode toggle, and tags distinct scope keys', async () => {
    const defaultPrompt = makePrompt('default-hash', 5055, 1623, ['read_file', 'write_file', 'exec_shell']);
    const planPrompt = makePrompt('plan-hash', 1623, 450, ['read_file', 'todo_write']);
    compileProductPromptMock
      .mockResolvedValueOnce(defaultPrompt)
      .mockResolvedValueOnce(planPrompt)
      .mockResolvedValueOnce(defaultPrompt);

    const base = makeBaseParams({ bootstrapped: true, activeSessionId: 'sess-plan', permissionPolicy: null });
    renderHook(base);
    await vi.advanceTimersByTimeAsync(60);
    expect(compileProductPromptMock).toHaveBeenCalledTimes(1);
    expect(compileProductPromptMock.mock.calls[0]?.[0]).not.toHaveProperty('permissionPolicy');
    expect(renderHook(base).compiledPrompt?.stablePrefixHash).toBe('default-hash');

    // Toggle into Plan Mode -> triggers debounced re-fetch with permissionPolicy: 'plan'
    const planParams = { ...base, permissionPolicy: 'plan' as const };
    renderHook(planParams);
    await vi.advanceTimersByTimeAsync(60);
    expect(compileProductPromptMock).toHaveBeenCalledTimes(2);
    expect(compileProductPromptMock.mock.calls[1]?.[0]).toMatchObject({ permissionPolicy: 'plan' });
    expect(renderHook(planParams).compiledPrompt?.stablePrefixHash).toBe('plan-hash');
    expect(renderHook(planParams).compiledPrompt?.activeToolNames).toEqual(['read_file', 'todo_write']);

    // Toggle back to default mode -> triggers debounced re-fetch omitting permissionPolicy
    renderHook(base);
    await vi.advanceTimersByTimeAsync(60);
    expect(compileProductPromptMock).toHaveBeenCalledTimes(3);
    expect(compileProductPromptMock.mock.calls[2]?.[0]).not.toHaveProperty('permissionPolicy');
    expect(renderHook(base).compiledPrompt?.stablePrefixHash).toBe('default-hash');

    const defaultScope = buildCompiledPromptScopeKey({ sessionId: 'sess-a', harnessMode: 'pi-sovereign', permissionPolicy: null });
    const fullScope = buildCompiledPromptScopeKey({ sessionId: 'sess-a', harnessMode: 'pi-sovereign', permissionPolicy: 'full' });
    const planScope = buildCompiledPromptScopeKey({ sessionId: 'sess-a', harnessMode: 'pi-sovereign', permissionPolicy: 'plan' });
    expect(defaultScope).toBe(fullScope);
    expect(planScope).not.toBe(defaultScope);
  });
});

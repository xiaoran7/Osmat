/**
 * Regression tests for `useCompiledPromptSync`:
 * - Cold-start debounced hydration once `bootstrapped` becomes true (with Prompts sidebar & Settings closed).
 * - Immediate stale `compiledPrompt` clearing and sequence invalidation on session switch / `resetCompiledPrompt`.
 * Author: Tanner
 */
import type { CompiledSystemPrompt, DeclarativeMemoryState, ProductHostCapabilities } from '@osmat/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const stateSlots: unknown[] = [];
const refSlots: Array<{ current: unknown }> = [];
const effectSlots: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }> = [];
let stateIdx = 0;
let refIdx = 0;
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
  useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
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

import { useCompiledPromptSync, type UseCompiledPromptSyncParams } from '../src/state/useCompiledPromptSync';

function makePrompt(hash: string, totalTokens: number, toolSchemaTokens: number): CompiledSystemPrompt {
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
    activeToolNames: [],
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
});

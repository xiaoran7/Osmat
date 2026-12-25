/**
 * Behavioral unit tests for `useAbortableProbe` covering sequence fencing,
 * overlap cancellation, invalidation, unmount cleanup, and `finally` ref cleanup.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

interface EffectRecord {
  fn: () => void | (() => void);
  deps?: unknown[];
  cleanup?: (() => void) | void;
}

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  effects: EffectRecord[];
  stateIdx: number;
  refIdx: number;
  effectIdx: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      }
      const setter = (next: unknown) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(h.states[idx]) : next;
      };
      return [h.states[idx], setter];
    },
    useRef(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useCallback(fn: unknown, deps: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useCallback(fn as never, deps);
      return fn;
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(fn, deps);
      const idx = h.effectIdx++;
      const prev = h.effects[idx];
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps![i]));
      if (changed) {
        if (prev?.cleanup) prev.cleanup();
        h.effects[idx] = { fn, deps };
      }
    },
  };
});

import { useAbortableProbe, type AbortableProbeState } from '../src/utils/useAbortableProbe';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createHarness(): HookHarness {
  return { states: [], refs: [], effects: [], stateIdx: 0, refIdx: 0, effectIdx: 0 };
}

function runPendingEffects(h: HookHarness) {
  for (const eff of h.effects) {
    if (eff && eff.cleanup === undefined && eff.fn) {
      const fn = eff.fn;
      eff.fn = null as unknown as () => void;
      eff.cleanup = fn();
    }
  }
}

function unmountHarness(h: HookHarness) {
  for (const eff of h.effects) {
    if (eff?.cleanup) {
      eff.cleanup();
      eff.cleanup = undefined;
    }
  }
}

function mountProbe<TResult, TKey = true>() {
  const h = createHarness();
  harnessBox.current = h;
  const render = (): AbortableProbeState<TResult, TKey> => {
    h.stateIdx = 0;
    h.refIdx = 0;
    h.effectIdx = 0;
    const state = useAbortableProbe<TResult, TKey>();
    runPendingEffects(h);
    return state;
  };
  return { harness: h, render };
}

afterEach(() => {
  if (harnessBox.current) unmountHarness(harnessBox.current);
  harnessBox.current = null;
  vi.restoreAllMocks();
});

describe('useAbortableProbe', () => {
  it('tracks running/result state and clears the active AbortController ref inside finally', async () => {
    const { harness, render } = mountProbe<{ ok: boolean; latencyMs: number }>();
    const d1 = createDeferred<{ ok: boolean; latencyMs: number }>();
    let capturedSignal: AbortSignal | undefined;

    let state = render();
    expect(state.running).toBe(false);
    expect(state.activeKey).toBeNull();
    expect(state.result).toBeNull();

    const p1 = state.run((signal) => {
      capturedSignal = signal;
      return d1.promise;
    });

    state = render();
    expect(state.running).toBe(true);
    expect(state.activeKey).toBe(true);
    expect(state.result).toBeNull();
    expect(capturedSignal?.aborted).toBe(false);

    d1.resolve({ ok: true, latencyMs: 18 });
    const returned = await p1;
    expect(returned).toEqual({ ok: true, latencyMs: 18 });

    state = render();
    expect(state.running).toBe(false);
    expect(state.activeKey).toBeNull();
    expect(state.result).toEqual({ ok: true, latencyMs: 18 });

    // Because finally cleared abortRef.current, subsequent invalidate() and unmount must not abort the completed signal
    state.invalidate();
    unmountHarness(harness);
    expect(capturedSignal?.aborted).toBe(false);
  });

  it('aborts prior keyed probes, ignores stale completions, and preserves the newer controller ref', async () => {
    const { render } = mountProbe<string, string>();
    const d1 = createDeferred<string>();
    const d2 = createDeferred<string>();
    const signals: AbortSignal[] = [];

    let state = render();
    const p1 = state.run((signal) => {
      signals.push(signal);
      return d1.promise;
    }, 'web-search');

    state = render();
    expect(state.activeKey).toBe('web-search');

    const p2 = state.run((signal) => {
      signals.push(signal);
      return d2.promise;
    }, 'vision');

    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
    state = render();
    expect(state.activeKey).toBe('vision');
    expect(state.result).toBeNull();

    // Stale probe 1 resolves while probe 2 is still in flight -> must not touch activeKey, result, or probe 2's controller ref
    d1.resolve('[web-search] stale');
    expect(await p1).toBeUndefined();

    state = render();
    expect(state.running).toBe(true);
    expect(state.activeKey).toBe('vision');
    expect(state.result).toBeNull();

    // Probe 2 finishes cleanly
    d2.resolve('[vision] ok');
    expect(await p2).toBe('[vision] ok');

    state = render();
    expect(state.running).toBe(false);
    expect(state.activeKey).toBeNull();
    expect(state.result).toBe('[vision] ok');
  });

  it('aborts an in-flight probe on invalidate() and discards its late response', async () => {
    const { render } = mountProbe<string>();
    const d = createDeferred<string>();
    let capturedSignal: AbortSignal | undefined;

    let state = render();
    const pending = state.run((signal) => {
      capturedSignal = signal;
      return d.promise;
    });

    state = render();
    expect(state.running).toBe(true);

    state.invalidate();
    expect(capturedSignal?.aborted).toBe(true);

    state = render();
    expect(state.running).toBe(false);
    expect(state.activeKey).toBeNull();
    expect(state.result).toBeNull();

    d.resolve('late-result');
    expect(await pending).toBeUndefined();

    state = render();
    expect(state.result).toBeNull();
  });

  it('aborts an in-flight probe on unmount and ignores late settlement', async () => {
    const { harness, render } = mountProbe<string, string>();
    const d = createDeferred<string>();
    let capturedSignal: AbortSignal | undefined;

    const state = render();
    const pending = state.run((signal) => {
      capturedSignal = signal;
      return d.promise;
    }, 'docs');

    expect(capturedSignal?.aborted).toBe(false);
    unmountHarness(harness);
    expect(capturedSignal?.aborted).toBe(true);

    d.resolve('[docs] after-unmount');
    expect(await pending).toBeUndefined();
    // State was not updated after unmount
    expect(harness.states[0]).toBeNull();
  });

  it('resets running state and clears abortRef in finally when the probe task rejects', async () => {
    const { render } = mountProbe<string>();
    const d = createDeferred<string>();
    let capturedSignal: AbortSignal | undefined;

    let state = render();
    const pending = state.run((signal) => {
      capturedSignal = signal;
      return d.promise;
    });

    d.reject(new Error('network_down'));
    await expect(pending).rejects.toThrow('network_down');

    state = render();
    expect(state.running).toBe(false);
    expect(state.activeKey).toBeNull();
    expect(state.result).toBeNull();

    // finally cleared abortRef.current so invalidate() does not abort the rejected controller
    state.invalidate();
    expect(capturedSignal?.aborted).toBe(false);
  });
});

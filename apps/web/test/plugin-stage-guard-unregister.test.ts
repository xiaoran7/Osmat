/**
 * Regression suite for runtime plugin unregistration in `useDisabledPluginStageReset`.
 * Verifies that removing an enabled plugin via `registry.unregister` resets primaryStage,
 * prunes stageTrail, evicts mountedPluginStages, and runs reset callbacks without duplicate calls.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  stateIdx: number;
  refIdx: number;
  effects: Array<{ fn: () => void | (() => void); deps?: unknown[] }>;
  prevDeps: Array<unknown[] | undefined>;
  cleanups: Array<(() => void) | undefined>;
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
      h.effects[idx] = { fn, deps };
    },
  };
});

import { createHostPluginRegistry, type HostPluginEntry } from '../src/plugins/registry';
import type { PrimaryStageId } from '../src/utils/experienceContinuity';
import {
  useDisabledPluginStageReset,
  type PluginStageMountLatches,
  type StageTrailEntry,
} from '../src/utils/pluginStageGuard';

function createHarness(): HookHarness {
  return {
    states: [],
    refs: [],
    stateIdx: 0,
    refIdx: 0,
    effects: [],
    prevDeps: [],
    cleanups: [],
    effectIdx: 0,
  };
}

function flushEffects(h: HookHarness): void {
  for (let i = 0; i < h.effects.length; i += 1) {
    const entry = h.effects[i];
    if (!entry) continue;
    const prev = h.prevDeps[i];
    const changed =
      !prev ||
      !entry.deps ||
      prev.length !== entry.deps.length ||
      entry.deps.some((v, idx) => !Object.is(v, prev[idx]));
    if (changed) {
      h.cleanups[i]?.();
      const cleanup = entry.fn();
      h.cleanups[i] = typeof cleanup === 'function' ? cleanup : undefined;
      h.prevDeps[i] = entry.deps ? [...entry.deps] : undefined;
    }
  }
}

function makeStagePluginEntry(
  id: string,
  opts?: { enabled?: boolean; configLoaded?: boolean; installed?: boolean },
): HostPluginEntry {
  const enabled = opts?.enabled ?? true;
  return {
    id,
    configLoaded: opts?.configLoaded ?? true,
    manifest: {
      id,
      name: `${id} plugin`,
      version: '1.0.0',
      category: 'observability',
      installed: opts?.installed ?? true,
      enabled,
      status: enabled ? 'ready' : 'disabled',
      description: `Synthetic stage plugin ${id}`,
      capabilities: ['stage'],
      uiSlots: [
        {
          slot: 'stage',
          label: id,
          requiresEnabled: true,
        },
      ],
    },
    stage: {
      render: () => null,
    },
  };
}

afterEach(() => {
  harnessBox.current = null;
  vi.restoreAllMocks();
});

describe('useDisabledPluginStageReset runtime plugin unregistration', () => {
  it('resets active primaryStage, prunes stageTrail, evicts mountedPluginStages, and fires reset callbacks on registry.unregister', () => {
    const h = createHarness();
    harnessBox.current = h;
    const registry = createHostPluginRegistry([
      makeStagePluginEntry('magpie', { enabled: true, configLoaded: true }),
      makeStagePluginEntry('dovet', { enabled: true, configLoaded: true }),
    ]);

    let stage: PrimaryStageId = 'magpie';
    const setPrimaryStage = vi.fn((next: PrimaryStageId) => {
      stage = next;
    });
    const onResetMagpieMount = vi.fn();
    const onResetDovetMount = vi.fn();
    const onResetPluginMount = vi.fn();
    const stageTrail = {
      current: [
        { stage: 'local' },
        { stage: 'magpie', plugin: 'magpie' },
        { stage: 'dovet', plugin: 'dovet' },
      ] as StageTrailEntry[],
    };

    const renderGuard = (): PluginStageMountLatches => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.effectIdx = 0;
      const latches = useDisabledPluginStageReset({
        primaryStage: stage,
        setPrimaryStage,
        stageTrail,
        registry,
        onResetMagpieMount,
        onResetDovetMount,
        onResetPluginMount,
      });
      flushEffects(h);
      return latches;
    };

    // Initial render while magpie is registered and enabled
    let latches = renderGuard();
    expect(stage).toBe('magpie');
    expect(latches.mountedPluginStages).toEqual(['magpie']);
    expect(latches.magpieStageMounted).toBe(true);
    expect(setPrimaryStage).not.toHaveBeenCalled();
    expect(onResetMagpieMount).not.toHaveBeenCalled();
    expect(onResetPluginMount).not.toHaveBeenCalled();

    // Unregister active magpie plugin at runtime
    registry.unregister('magpie');
    renderGuard();

    expect(stage).toBe('local');
    expect(setPrimaryStage).toHaveBeenCalledTimes(1);
    expect(setPrimaryStage).toHaveBeenCalledWith('local');
    expect(stageTrail.current).toEqual([
      { stage: 'local' },
      { stage: 'dovet', plugin: 'dovet' },
    ]);
    expect(onResetMagpieMount).toHaveBeenCalledTimes(1);
    expect(onResetDovetMount).not.toHaveBeenCalled();
    expect(onResetPluginMount).toHaveBeenCalledTimes(1);
    expect(onResetPluginMount).toHaveBeenCalledWith('magpie');

    // Re-render after state settles: mountedPluginStages has evicted magpie and no duplicate callbacks fire
    latches = renderGuard();
    expect(latches.mountedPluginStages).toEqual([]);
    expect(latches.magpieStageMounted).toBe(false);
    expect(onResetMagpieMount).toHaveBeenCalledTimes(1);
    expect(onResetPluginMount).toHaveBeenCalledTimes(1);
  });

  it('does not fire duplicate reset callbacks when unregistering an already disabled plugin', () => {
    const h = createHarness();
    harnessBox.current = h;
    const registry = createHostPluginRegistry([
      makeStagePluginEntry('magpie', { enabled: true, configLoaded: true }),
    ]);

    let stage: PrimaryStageId = 'magpie';
    const setPrimaryStage = vi.fn((next: PrimaryStageId) => {
      stage = next;
    });
    const onResetMagpieMount = vi.fn();
    const onResetPluginMount = vi.fn();
    const stageTrail = {
      current: [{ stage: 'local' }, { stage: 'magpie' }] as StageTrailEntry[],
    };

    const renderGuard = (): PluginStageMountLatches => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.effectIdx = 0;
      const latches = useDisabledPluginStageReset({
        primaryStage: stage,
        setPrimaryStage,
        stageTrail,
        registry,
        onResetMagpieMount,
        onResetPluginMount,
      });
      flushEffects(h);
      return latches;
    };

    // Enabled -> disabled via config toggle
    renderGuard();
    registry.register(makeStagePluginEntry('magpie', { enabled: false, configLoaded: true }));
    renderGuard();
    expect(stage).toBe('local');
    expect(onResetMagpieMount).toHaveBeenCalledTimes(1);
    expect(onResetPluginMount).toHaveBeenCalledTimes(1);

    // Unregistering the already disabled plugin must not invoke reset callbacks again
    registry.unregister('magpie');
    renderGuard();
    expect(onResetMagpieMount).toHaveBeenCalledTimes(1);
    expect(onResetPluginMount).toHaveBeenCalledTimes(1);
  });

  it('preserves cold-start and re-enable behavior when a previously unregistered plugin is re-registered', () => {
    const h = createHarness();
    harnessBox.current = h;
    const registry = createHostPluginRegistry([
      makeStagePluginEntry('custom-board', { enabled: true, configLoaded: true }),
    ]);

    let stage: PrimaryStageId = 'custom-board';
    const setPrimaryStage = vi.fn((next: PrimaryStageId) => {
      stage = next;
    });
    const onResetPluginMount = vi.fn();
    const stageTrail = {
      current: [{ stage: 'local' }, { stage: 'custom-board', plugin: 'custom-board' }] as StageTrailEntry[],
    };

    const renderGuard = (): PluginStageMountLatches => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.effectIdx = 0;
      const latches = useDisabledPluginStageReset({
        primaryStage: stage,
        setPrimaryStage,
        stageTrail,
        registry,
        onResetPluginMount,
      });
      flushEffects(h);
      return latches;
    };

    // Active custom plugin -> unregistered -> resets to local
    renderGuard();
    registry.unregister('custom-board');
    renderGuard();
    expect(stage).toBe('local');
    expect(stageTrail.current).toEqual([{ stage: 'local' }]);
    expect(onResetPluginMount).toHaveBeenCalledTimes(1);
    expect(onResetPluginMount).toHaveBeenCalledWith('custom-board');

    // Re-registered with enabled=false, configLoaded=false (cold start): must NOT trigger reset
    stage = 'custom-board';
    registry.register(makeStagePluginEntry('custom-board', { enabled: false, configLoaded: false }));
    renderGuard();
    expect(stage).toBe('custom-board');
    expect(onResetPluginMount).toHaveBeenCalledTimes(1);

    // Enabled again -> stays active
    registry.register(makeStagePluginEntry('custom-board', { enabled: true, configLoaded: true }));
    const latches = renderGuard();
    expect(stage).toBe('custom-board');
    expect(latches.mountedPluginStages).toEqual(['custom-board']);
    expect(onResetPluginMount).toHaveBeenCalledTimes(1);
  });
});

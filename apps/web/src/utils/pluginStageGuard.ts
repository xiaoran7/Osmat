/**
 * Pure stage resolution & disabled-plugin reset helpers (`pluginStageGuard.ts`).
 * Keeps plugin stage fallback and trail pruning cohesive and under App.tsx line budget.
 * Author: Tanner
 */
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import type { HostPluginRegistry, HostPluginStageStateSnapshot } from '../plugins/registry';
import type { PrimaryStageId } from './experienceContinuity';

export interface StageTrailEntry {
  stage: PrimaryStageId;
  plugin?: string;
}

export interface PluginStageFlags {
  magpieEnabled?: boolean;
  dovetEnabled?: boolean;
  enabledPlugins?: Readonly<Record<string, boolean>>;
  registry?: HostPluginRegistry;
}

export interface PluginDisableConfirmation {
  magpieConfirmedDisabled?: boolean;
  dovetConfirmedDisabled?: boolean;
  disabledPluginIds?: ReadonlySet<string> | ReadonlyArray<string>;
}

export type PluginStageFlagsInput = HostPluginRegistry | PluginStageFlags | Readonly<Record<string, boolean>>;

function isRegistryLike(value: unknown): value is HostPluginRegistry {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as HostPluginRegistry).isPluginEnabled === 'function' &&
    typeof (value as HostPluginRegistry).getStageStateSnapshot === 'function'
  );
}

function isStageEnabledInInput(stageId: string, input: PluginStageFlagsInput): boolean {
  if (isRegistryLike(input)) {
    return input.isPluginEnabled(stageId);
  }
  const obj = input as PluginStageFlags & Readonly<Record<string, unknown>>;
  if (obj.registry && isRegistryLike(obj.registry)) {
    return obj.registry.isPluginEnabled(stageId);
  }
  if (obj.enabledPlugins && stageId in obj.enabledPlugins) {
    return Boolean(obj.enabledPlugins[stageId]);
  }
  if (stageId in obj && typeof obj[stageId] === 'boolean') {
    return Boolean(obj[stageId]);
  }
  if (stageId === 'magpie' && typeof obj.magpieEnabled === 'boolean') {
    return obj.magpieEnabled;
  }
  if (stageId === 'dovet' && typeof obj.dovetEnabled === 'boolean') {
    return obj.dovetEnabled;
  }
  return false;
}

function toDisabledIdSet(
  confirmed: PluginDisableConfirmation | ReadonlySet<string> | ReadonlyArray<string>,
): ReadonlySet<string> {
  if (confirmed instanceof Set) return confirmed;
  if (Array.isArray(confirmed)) return new Set(confirmed);
  const out = new Set<string>();
  const obj = confirmed as PluginDisableConfirmation;
  if (obj.disabledPluginIds) {
    for (const id of obj.disabledPluginIds) out.add(id);
  }
  if (obj.magpieConfirmedDisabled) out.add('magpie');
  if (obj.dovetConfirmedDisabled) out.add('dovet');
  return out;
}

export function resolveEffectivePrimaryStage(
  primaryStage: PrimaryStageId,
  flags: PluginStageFlagsInput,
): PrimaryStageId {
  if (primaryStage === 'local') return 'local';
  return isStageEnabledInInput(primaryStage, flags) ? primaryStage : 'local';
}

export function shouldResetDisabledPluginStage(
  primaryStage: PrimaryStageId,
  confirmed: PluginDisableConfirmation | ReadonlySet<string> | ReadonlyArray<string>,
): boolean {
  if (primaryStage === 'local') return false;
  return toDisabledIdSet(confirmed).has(primaryStage);
}

export function pruneDisabledPluginStageTrail(
  trail: readonly StageTrailEntry[],
  confirmed: PluginDisableConfirmation | ReadonlySet<string> | ReadonlyArray<string>,
): StageTrailEntry[] {
  const disabledIds = toDisabledIdSet(confirmed);
  if (disabledIds.size === 0) {
    return [...trail];
  }
  return trail.filter((entry) => {
    if (entry.stage !== 'local' && disabledIds.has(entry.stage)) return false;
    if (entry.plugin && disabledIds.has(entry.plugin)) return false;
    return true;
  });
}

export interface PluginStageResetState {
  config: { enabled: boolean };
  configLoaded?: boolean;
}

export interface PluginStageMountLatches {
  mountedPluginStages: ReadonlyArray<string>;
  dovetStageMounted: boolean;
  magpieStageMounted: boolean;
  markStageMounted: (stage: PrimaryStageId) => void;
}

export function useDisabledPluginStageReset(params: {
  primaryStage: PrimaryStageId;
  setPrimaryStage: (next: PrimaryStageId) => void;
  stageTrail: MutableRefObject<StageTrailEntry[]>;
  registry?: HostPluginRegistry;
  pluginStates?: Readonly<Record<string, HostPluginStageStateSnapshot>>;
  magpiePlugin?: PluginStageResetState;
  dovetPlugin?: PluginStageResetState;
  onResetMagpieMount?: () => void;
  onResetDovetMount?: () => void;
  onResetPluginMount?: (pluginId: string) => void;
}): PluginStageMountLatches {
  const {
    primaryStage,
    setPrimaryStage,
    stageTrail,
    registry,
    pluginStates,
    magpiePlugin,
    dovetPlugin,
    onResetMagpieMount,
    onResetDovetMount,
    onResetPluginMount,
  } = params;
  const [mountedPluginStages, setMountedPluginStages] = useState<string[]>(() =>
    primaryStage !== 'local' ? [primaryStage] : [],
  );
  const currentStates: Record<string, HostPluginStageStateSnapshot> = registry
    ? registry.getStageStateSnapshot()
    : pluginStates
      ? { ...pluginStates }
      : {
          ...(magpiePlugin
            ? { magpie: { enabled: magpiePlugin.config.enabled, configLoaded: Boolean(magpiePlugin.configLoaded) } }
            : {}),
          ...(dovetPlugin
            ? { dovet: { enabled: dovetPlugin.config.enabled, configLoaded: Boolean(dovetPlugin.configLoaded) } }
            : {}),
        };
  const stateSignature = Object.entries(currentStates)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, st]) => `${id}:${st.enabled ? 1 : 0}:${st.configLoaded ? 1 : 0}`)
    .join('|');
  const prevRef = useRef<Record<string, boolean>>({});
  const statesRef = useRef(currentStates);
  statesRef.current = currentStates;
  const resetCallbacksRef = useRef({ onResetMagpieMount, onResetDovetMount, onResetPluginMount });
  resetCallbacksRef.current = { onResetMagpieMount, onResetDovetMount, onResetPluginMount };

  const markStageMounted = useCallback((stage: PrimaryStageId) => {
    if (stage === 'local') return;
    setMountedPluginStages((prev) => (prev.includes(stage) ? prev : [...prev, stage]));
  }, []);

  useEffect(() => {
    markStageMounted(primaryStage);
  }, [markStageMounted, primaryStage]);

  useEffect(() => {
    const prev = prevRef.current;
    const latest = statesRef.current;
    const disabledIds = new Set<string>();
    const nextPrev: Record<string, boolean> = {};
    for (const [pluginId, st] of Object.entries(latest)) {
      const wasEnabled = Boolean(prev[pluginId]);
      if (!st.enabled && (wasEnabled || st.configLoaded)) {
        disabledIds.add(pluginId);
      }
      nextPrev[pluginId] = st.enabled;
    }
    for (const [pluginId, wasEnabled] of Object.entries(prev)) {
      if (wasEnabled && !(pluginId in latest)) {
        disabledIds.add(pluginId);
      }
    }
    prevRef.current = nextPrev;
    if (disabledIds.size === 0) return;
    stageTrail.current = pruneDisabledPluginStageTrail(stageTrail.current, disabledIds);
    setMountedPluginStages((prevMounted) => {
      const filtered = prevMounted.filter((id) => !disabledIds.has(id));
      return filtered.length === prevMounted.length ? prevMounted : filtered;
    });
    for (const disabledId of disabledIds) {
      if (disabledId === 'magpie') resetCallbacksRef.current.onResetMagpieMount?.();
      if (disabledId === 'dovet') resetCallbacksRef.current.onResetDovetMount?.();
      resetCallbacksRef.current.onResetPluginMount?.(disabledId);
    }
    if (shouldResetDisabledPluginStage(primaryStage, disabledIds)) {
      setPrimaryStage('local');
    }
  }, [primaryStage, setPrimaryStage, stageTrail, stateSignature]);

  return {
    mountedPluginStages,
    dovetStageMounted: mountedPluginStages.includes('dovet'),
    magpieStageMounted: mountedPluginStages.includes('magpie'),
    markStageMounted,
  };
}

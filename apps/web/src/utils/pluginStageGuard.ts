/**
 * Pure stage resolution & disabled-plugin reset helpers (`pluginStageGuard.ts`).
 * Keeps plugin stage fallback and trail pruning cohesive and under App.tsx line budget.
 * Author: Tanner
 */
import { useEffect, useRef, type MutableRefObject } from 'react';
import type { PrimaryStageId } from './experienceContinuity';

export interface StageTrailEntry {
  stage: PrimaryStageId;
  plugin?: string;
}

export interface PluginStageFlags {
  magpieEnabled: boolean;
  dovetEnabled: boolean;
}

export interface PluginDisableConfirmation {
  magpieConfirmedDisabled: boolean;
  dovetConfirmedDisabled: boolean;
}

export function resolveEffectivePrimaryStage(
  primaryStage: PrimaryStageId,
  flags: PluginStageFlags,
): PrimaryStageId {
  if (primaryStage === 'magpie' && !flags.magpieEnabled) return 'local';
  if (primaryStage === 'dovet' && !flags.dovetEnabled) return 'local';
  return primaryStage;
}

export function shouldResetDisabledPluginStage(
  primaryStage: PrimaryStageId,
  confirmed: PluginDisableConfirmation,
): boolean {
  return (
    (primaryStage === 'magpie' && confirmed.magpieConfirmedDisabled) ||
    (primaryStage === 'dovet' && confirmed.dovetConfirmedDisabled)
  );
}

export function pruneDisabledPluginStageTrail(
  trail: readonly StageTrailEntry[],
  confirmed: PluginDisableConfirmation,
): StageTrailEntry[] {
  if (!confirmed.magpieConfirmedDisabled && !confirmed.dovetConfirmedDisabled) {
    return [...trail];
  }
  return trail.filter((entry) => {
    if (confirmed.magpieConfirmedDisabled && entry.stage === 'magpie') return false;
    if (confirmed.dovetConfirmedDisabled && entry.stage === 'dovet') return false;
    return true;
  });
}

export interface PluginStageResetState {
  config: { enabled: boolean };
  configLoaded?: boolean;
}

export function useDisabledPluginStageReset(params: {
  primaryStage: PrimaryStageId;
  setPrimaryStage: (next: PrimaryStageId) => void;
  stageTrail: MutableRefObject<StageTrailEntry[]>;
  magpiePlugin: PluginStageResetState;
  dovetPlugin: PluginStageResetState;
}): void {
  const { primaryStage, setPrimaryStage, stageTrail, magpiePlugin, dovetPlugin } = params;
  const magpieEnabled = magpiePlugin.config.enabled;
  const magpieConfigLoaded = Boolean(magpiePlugin.configLoaded);
  const dovetEnabled = dovetPlugin.config.enabled;
  const dovetConfigLoaded = Boolean(dovetPlugin.configLoaded);
  const prevRef = useRef({ magpie: magpieEnabled, dovet: dovetEnabled });

  useEffect(() => {
    const prev = prevRef.current;
    const confirmed: PluginDisableConfirmation = {
      magpieConfirmedDisabled: !magpieEnabled && (prev.magpie || magpieConfigLoaded),
      dovetConfirmedDisabled: !dovetEnabled && (prev.dovet || dovetConfigLoaded),
    };
    prevRef.current = { magpie: magpieEnabled, dovet: dovetEnabled };
    if (!confirmed.magpieConfirmedDisabled && !confirmed.dovetConfirmedDisabled) return;
    stageTrail.current = pruneDisabledPluginStageTrail(stageTrail.current, confirmed);
    if (shouldResetDisabledPluginStage(primaryStage, confirmed)) {
      setPrimaryStage('local');
    }
  }, [primaryStage, setPrimaryStage, stageTrail, magpieEnabled, magpieConfigLoaded, dovetEnabled, dovetConfigLoaded]);
}

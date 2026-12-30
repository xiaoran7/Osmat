/**
 * Pure steer run-config parsing and fail-closed mismatch detection (`steer-config.ts`).
 * Author: Tanner
 */
import {
  isHarnessMode,
  isPermissionPolicy,
  isReasoningEffort,
  type HarnessMode,
  type ModelStrengthProfile,
  type PermissionPolicy,
  type ReasoningEffort,
} from '@osmat/protocol';

export interface SteerRunConfig {
  modelId?: string;
  requestedModelId?: string;
  effort?: ReasoningEffort | '';
  requestedEffort?: ReasoningEffort | '';
  harnessMode?: HarnessMode;
  requestedHarnessMode?: HarnessMode;
  permissionPolicy?: PermissionPolicy;
}

export type SteerConfigMismatchField =
  | 'uninitialized'
  | 'modelId'
  | 'effort'
  | 'harnessMode'
  | 'permissionPolicy';

export type ParseExpectedSteerConfigResult =
  | { ok: true; config: SteerRunConfig | undefined }
  | { ok: false; error: 'invalid_expected_config' };

export function resolveEffectiveHarnessMode(
  baseMode: HarnessMode,
  strengthProfile?: ModelStrengthProfile,
): HarnessMode {
  if (strengthProfile === 'strong-pi') return 'pi-sovereign';
  if (strengthProfile === 'weak-omo') return baseMode === 'omo-dag' ? 'omo-dag' : 'omo-guarded';
  return baseMode;
}

export function parseExpectedSteerConfig(raw: unknown): ParseExpectedSteerConfigResult {
  if (raw === undefined || raw === null) return { ok: true, config: undefined };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'invalid_expected_config' };
  }
  const input = raw as Record<string, unknown>;
  const config: SteerRunConfig = {};

  if (input.modelId !== undefined) {
    if (typeof input.modelId !== 'string') return { ok: false, error: 'invalid_expected_config' };
    const trimmed = input.modelId.trim();
    if (trimmed) config.modelId = trimmed;
  }

  if (input.effort !== undefined) {
    if (input.effort === '') {
      config.effort = '';
    } else if (isReasoningEffort(input.effort)) {
      config.effort = input.effort;
    } else {
      return { ok: false, error: 'invalid_expected_config' };
    }
  }

  if (input.harnessMode !== undefined) {
    if (!isHarnessMode(input.harnessMode)) return { ok: false, error: 'invalid_expected_config' };
    config.harnessMode = input.harnessMode;
  }

  if (input.permissionPolicy !== undefined) {
    if (!isPermissionPolicy(input.permissionPolicy)) {
      return { ok: false, error: 'invalid_expected_config' };
    }
    config.permissionPolicy = input.permissionPolicy;
  }

  return { ok: true, config };
}

export function findSteerConfigMismatch(
  locked: SteerRunConfig | undefined,
  expected: SteerRunConfig | undefined,
): SteerConfigMismatchField | null {
  if (!expected) return null;
  if (!locked) return 'uninitialized';

  if (expected.modelId !== undefined) {
    const matchesResolved = locked.modelId !== undefined && expected.modelId === locked.modelId;
    const matchesRequested =
      locked.requestedModelId !== undefined && expected.modelId === locked.requestedModelId;
    if (!matchesResolved && !matchesRequested) return 'modelId';
  }

  if (expected.effort !== undefined) {
    const matchesResolved = locked.effort !== undefined && expected.effort === locked.effort;
    const matchesRequested =
      locked.requestedEffort !== undefined && expected.effort === locked.requestedEffort;
    if (!matchesResolved && !matchesRequested) return 'effort';
  }

  if (expected.harnessMode !== undefined) {
    const matchesResolved =
      locked.harnessMode !== undefined && expected.harnessMode === locked.harnessMode;
    const matchesRequested =
      locked.requestedHarnessMode !== undefined
      && expected.harnessMode === locked.requestedHarnessMode;
    if (!matchesResolved && !matchesRequested) return 'harnessMode';
  }

  if (expected.permissionPolicy !== undefined) {
    if (locked.permissionPolicy !== expected.permissionPolicy) return 'permissionPolicy';
  }

  return null;
}

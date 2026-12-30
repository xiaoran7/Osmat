import { isPermissionPolicy, type HarnessMode, type PermissionPolicy } from '@osmat/protocol';

/**
 * Pure runtime permission-policy resolution for `POST /v1/runs/stream`.
 * Extracted from `routes-product-runtime.ts` to keep route handlers concise and <= 800 lines.
 * Author: Tanner
 */

export function parseRequestedPermissionPolicy(raw: unknown): PermissionPolicy | undefined {
  return isPermissionPolicy(raw) ? raw : undefined;
}

export function resolveRuntimePermissionConfig(params: {
  requestedPolicy?: PermissionPolicy;
  requestedMode: HarnessMode;
  disableApprovals?: boolean;
  enableApprovals?: boolean;
}): { permissionPolicy: PermissionPolicy; enableLiveApprovals: boolean } {
  const permissionPolicy: PermissionPolicy =
    params.requestedPolicy
    ?? (params.requestedMode === 'omo-guarded'
      ? 'strict'
      : params.requestedMode === 'pi-sovereign'
        ? 'full'
        : 'auto');
  const enableLiveApprovals =
    permissionPolicy !== 'plan'
    && params.disableApprovals !== true;
  return { permissionPolicy, enableLiveApprovals };
}

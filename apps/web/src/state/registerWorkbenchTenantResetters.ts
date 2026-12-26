/**
 * Registers all workbench in-memory tenant cache resetters and the bootstrap SWR
 * tenant scope listener with `platformCacheReset.ts` when the authenticated workbench
 * initializes.
 * Author: Tanner
 */
import { clearAgentHubInsightsCache } from '../lib/agenthubInsightsCache';
import {
  registerPlatformTenantResetHook,
  registerPlatformTenantScopeListener,
} from '../lib/platformCacheReset';
import { clearApprovalCommandAttempts, clearQuestionCommandAttempts } from './agentHubFsm';
import { clearCachedRemoteSessionEvents } from './agentHubPreload';
import { disconnectArchiveSync, resetArchiveCapabilities } from './archivedSessionsStore';
import { clearBootstrapSwrSnapshot, setBootstrapSwrTenantScope } from './bootstrapSwrCache';
import { resetEphemeralTenantStores } from './ephemeralStores';
import { resetStandaloneMemoryStore } from './productSseClient';
import { clearAllQuestionDrafts } from './questionDraftStore';
import { resetRemoteComposerCapabilities } from './remoteSessionPreferences';
import { resetDraftEndpointCapabilities } from './useSharedDraft';
import { invalidateSessionDraftMirror, resetScrollPositionMemory } from '../utils/experienceContinuity';

let registered = false;

export function registerWorkbenchTenantResetters(): void {
  if (registered) return;
  registered = true;
  registerPlatformTenantScopeListener('bootstrapSwr', setBootstrapSwrTenantScope);
  registerPlatformTenantResetHook('scrollPositionMemory', resetScrollPositionMemory, 'before-storage');
  registerPlatformTenantResetHook('sessionDraftMirror', invalidateSessionDraftMirror, 'before-storage');
  registerPlatformTenantResetHook('ephemeralTenantStores', resetEphemeralTenantStores, 'before-storage');
  registerPlatformTenantResetHook('bootstrapSwrSnapshot', clearBootstrapSwrSnapshot, 'before-storage');
  registerPlatformTenantResetHook('standaloneMemoryStore', resetStandaloneMemoryStore, 'before-storage');
  registerPlatformTenantResetHook('agentHubInsightsCache', clearAgentHubInsightsCache, 'before-storage');
  registerPlatformTenantResetHook('remoteSessionEvents', clearCachedRemoteSessionEvents, 'before-storage');
  registerPlatformTenantResetHook('approvalCommandAttempts', clearApprovalCommandAttempts, 'before-storage');
  registerPlatformTenantResetHook('questionCommandAttempts', clearQuestionCommandAttempts, 'before-storage');
  registerPlatformTenantResetHook('questionDrafts', clearAllQuestionDrafts, 'before-storage');
  registerPlatformTenantResetHook('archiveSync', disconnectArchiveSync, 'after-storage');
  registerPlatformTenantResetHook('archiveCapabilities', resetArchiveCapabilities, 'after-storage');
  registerPlatformTenantResetHook('draftEndpointCapabilities', resetDraftEndpointCapabilities, 'after-storage');
  registerPlatformTenantResetHook('remoteComposerCapabilities', resetRemoteComposerCapabilities, 'after-storage');
}

/**
 * Osmat — Gateway Switch Client-Side State Reset Helper (`productGatewaySwitch.ts`).
 * Extracted from `useProductStore.ts` to keep store orchestration under the 800-line ceiling
 * while guaranteeing full cross-gateway isolation on `saveGatewayBaseUrl`.
 * Author: Tanner
 */
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type {
  CompiledSystemPrompt, DeclarativeMemoryState, EmbeddedAgentDescriptor, FileCheckpointRecord,
  ModelDescriptor, PersistentChatSession, ProductHostCapabilities, SessionTreeEntry,
  SkillDocument, WorkspaceDirectoryEntry,
} from '@osmat/protocol';
import type {
  ActiveStreamingRun, OsmatHomeMetadata, ProductSettingsState,
  QueuedFollowUpItem,
} from '../types/product';
import {
  clearBootstrapSwrSnapshot, getBootstrapSwrScopeEpoch, resolveBootstrapSwrScopeKey,
} from './productAndroidBridge';
import {
  DEFAULT_HOST_CAPABILITIES, DEFAULT_PRODUCT_SETTINGS, getStoredGatewayBaseUrl,
  setStoredGatewayBaseUrl,
} from './productApiClient';
import { EMPTY_DECLARATIVE_MEMORY, resetStandaloneMemoryStore } from './productSseClient';
import { resetEphemeralTenantStores } from './ephemeralStores';
import { invalidateSessionDraftMirror } from '../utils/experienceContinuity';
import type { ApprovalSnapshotTracker } from './nativeApprovalStore';

export interface GatewayScopeSnapshot {
  gatewaySeq: number;
  scopeKey: string;
  scopeEpoch: number;
  gatewayBaseUrl: string;
}

export interface GatewayScopeGuard {
  readonly snapshot: GatewayScopeSnapshot;
  isCurrent: () => boolean;
}

export function captureGatewayScopeGuard(
  gatewayScopeSeqRef?: MutableRefObject<number>,
): GatewayScopeGuard {
  const read = (): GatewayScopeSnapshot => ({
    gatewaySeq: gatewayScopeSeqRef?.current ?? 0,
    scopeKey: resolveBootstrapSwrScopeKey(),
    scopeEpoch: getBootstrapSwrScopeEpoch(),
    gatewayBaseUrl: getStoredGatewayBaseUrl(),
  });
  const snapshot = read();
  return {
    snapshot,
    isCurrent: () => {
      const current = read();
      return (
        current.gatewaySeq === snapshot.gatewaySeq &&
        current.scopeKey === snapshot.scopeKey &&
        current.scopeEpoch === snapshot.scopeEpoch &&
        current.gatewayBaseUrl === snapshot.gatewayBaseUrl
      );
    },
  };
}

export interface GatewaySwitchResetDeps {
  runEpochRef: MutableRefObject<number>;
  runAbortRef: MutableRefObject<AbortController | null>;
  manualAbortedRef: MutableRefObject<boolean>;
  setLastRunAborted: Dispatch<SetStateAction<boolean>>;
  streamingRunRef: MutableRefObject<ActiveStreamingRun | null>;
  setStreamingRun: Dispatch<SetStateAction<ActiveStreamingRun | null>>;
  liveEntriesRef: MutableRefObject<SessionTreeEntry[]>;
  activeRunSettledRef: MutableRefObject<Promise<void> | null>;
  queuedBySessionRef: MutableRefObject<Record<string, QueuedFollowUpItem[]>>;
  setQueuedBySession: Dispatch<SetStateAction<Record<string, QueuedFollowUpItem[]>>>;
  clearAllApprovals: () => void;
  submittingApprovalIdsRef: MutableRefObject<Set<string>>;
  approvalSnapshotRef: MutableRefObject<ApprovalSnapshotTracker>;
  selectSessionAbortRef: MutableRefObject<AbortController | null>;
  selectSessionSeqRef: MutableRefObject<number>;
  promptCompileSeqRef: MutableRefObject<number>;
  setActiveSessionId: (id: string) => void;
  sessionsRef: MutableRefObject<PersistentChatSession[]>;
  setSessions: Dispatch<SetStateAction<PersistentChatSession[]>>;
  setSessionsUnavailable: Dispatch<SetStateAction<boolean | undefined>>;
  settingsRef: MutableRefObject<ProductSettingsState>;
  setSettings: Dispatch<SetStateAction<ProductSettingsState>>;
  setWorkspaces: Dispatch<SetStateAction<WorkspaceDirectoryEntry[]>>;
  setSelectedWorkspacePathState: Dispatch<SetStateAction<string>>;
  workspaceExplicitlyClearedRef: MutableRefObject<boolean>;
  setHistory: Dispatch<SetStateAction<{ id: string; state: 'loading' | 'failed' } | null>>;
  setCheckpoints: Dispatch<SetStateAction<FileCheckpointRecord[]>>;
  setMemory: Dispatch<SetStateAction<DeclarativeMemoryState>>;
  setSkills: Dispatch<SetStateAction<SkillDocument[]>>;
  setModels: Dispatch<SetStateAction<ModelDescriptor[]>>;
  composerRef: MutableRefObject<{ models: ModelDescriptor[] }>;
  setOsmatHome: Dispatch<SetStateAction<OsmatHomeMetadata | null>>;
  setCompiledPrompt: Dispatch<SetStateAction<CompiledSystemPrompt | null>>;
  setServerVersion: Dispatch<SetStateAction<string>>;
  setHostCapabilities: Dispatch<SetStateAction<ProductHostCapabilities>>;
  setMagpieConnected: Dispatch<SetStateAction<boolean>>;
  setAgents: Dispatch<SetStateAction<EmbeddedAgentDescriptor[]>>;
  setAndroidStatus: Dispatch<SetStateAction<Record<string, unknown> | null>>;
  hydratedSessionLruRef: MutableRefObject<string[]>;
  deletedSessionIdsRef: MutableRefObject<Set<string>>;
  setGatewayBaseUrl: Dispatch<SetStateAction<string>>;
}

export function resetStateForGatewaySwitch(deps: GatewaySwitchResetDeps, url: string): void {
  // 1. Fence active runs and in-flight session/prompt loads before aborting.
  deps.runEpochRef.current += 1;
  deps.selectSessionSeqRef.current += 1;
  deps.promptCompileSeqRef.current += 1;

  deps.selectSessionAbortRef.current?.abort();
  deps.selectSessionAbortRef.current = null;
  deps.runAbortRef.current?.abort();
  deps.runAbortRef.current = null;

  deps.manualAbortedRef.current = false;
  deps.setLastRunAborted(false);
  deps.streamingRunRef.current = null;
  deps.setStreamingRun(null);
  deps.liveEntriesRef.current = [];
  deps.activeRunSettledRef.current = null;

  // 2. Clear queued prompts, pending approvals, ephemeral composer/usage/streaming stores, and draft scope.
  deps.queuedBySessionRef.current = {};
  deps.setQueuedBySession({});
  deps.clearAllApprovals();
  deps.submittingApprovalIdsRef.current.clear();
  deps.approvalSnapshotRef.current.settled.clear();
  deps.approvalSnapshotRef.current.issued += 1;
  resetEphemeralTenantStores();
  invalidateSessionDraftMirror();

  // 3. Reset all gateway-scoped state slices before persisting the new gateway URL.
  deps.setActiveSessionId('');
  deps.sessionsRef.current = [];
  deps.setSessions([]);
  deps.setSessionsUnavailable(undefined);
  deps.settingsRef.current = DEFAULT_PRODUCT_SETTINGS;
  deps.setSettings(DEFAULT_PRODUCT_SETTINGS);
  deps.setWorkspaces([]);
  deps.workspaceExplicitlyClearedRef.current = false;
  deps.setSelectedWorkspacePathState('');
  deps.setHistory(null);
  deps.setCheckpoints([]);
  deps.setMemory(EMPTY_DECLARATIVE_MEMORY);
  deps.setSkills([]);
  deps.composerRef.current.models = [];
  deps.setModels([]);
  deps.setOsmatHome(null);
  deps.setCompiledPrompt(null);
  deps.setServerVersion('');
  deps.setHostCapabilities(DEFAULT_HOST_CAPABILITIES);
  deps.setMagpieConnected(false);
  deps.setAgents([]);
  deps.setAndroidStatus(null);
  deps.hydratedSessionLruRef.current = [];
  deps.deletedSessionIdsRef.current.clear();

  // 4. Switch stored gateway URL and drop previous gateway's SWR snapshot and standalone memory cache.
  setStoredGatewayBaseUrl(url);
  clearBootstrapSwrSnapshot();
  resetStandaloneMemoryStore();
  deps.setGatewayBaseUrl(getStoredGatewayBaseUrl());
}

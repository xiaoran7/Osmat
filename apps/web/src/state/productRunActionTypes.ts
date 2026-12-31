/**
 * Osmat — Type definitions for `productRunActions.ts` (`productRunActionTypes.ts`).
 * Split from `productRunActions.ts` to keep every file well below the 800-line gate.
 * Author: Tanner
 */
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type {
  CompiledSystemPrompt, ExecutionPlane, FileCheckpointRecord, HarnessMode, ModelDescriptor,
  ModelGenerationParams, ModelStrengthProfile, PermissionPolicy, PersistentChatSession, ProductHostCapabilities,
  WebSearchMode, WireDocumentAttachment, WireImageAttachment,
} from '@osmat/protocol';
import type {
  ActiveCompareRun, ActiveStreamingRun, ComposerDocumentAttachment, ComposerImageAttachment, ConnectionRuntimeMode, LastRunOutcome, MainPageId,
  PendingRuntimeApproval, ProductEffortLevel, ProductSettingsState, QueuedFollowUpItem,
  QuotedSnippet,
} from '../types/product';
import type { ReattachCompareGroupParams } from './compareRunReattach';
export { selectActiveCompareGroupRuns } from './compareRunReattach';
import type { ActiveRunDescriptor, ExpectedSteerRunConfig } from './productSseClient';
import { resolveRunModelAndEffort } from './composerPreferences';
import { resolveStandaloneHarnessMode } from './androidToolCatalog';
import { mapHarnessToPermissionPolicy } from './productRunStreamProcessor';
import type { ApprovalSnapshotTracker, NativeApprovalMap } from './nativeApprovalStore';
import type { SendPromptOptions } from './productRunBranchActions';

export interface SteerActiveRunOptions {
  queuedId?: string;
  targetSessionId?: string;
  documents?: WireDocumentAttachment[];
  onAccepted?: () => void;
}

export interface ReattachActiveSessionRunOptions {
  prefetchedRuns?: readonly ActiveRunDescriptor[];
  approvalsAlreadyReconciled?: boolean;
}

export interface ProductRunActionsDeps {
  captureRunPage?: import('./productSessionPagination').CaptureRunPage;
  connectionMode: ConnectionRuntimeMode;
  settings: ProductSettingsState;
  hostCapabilities: ProductHostCapabilities;
  models: ModelDescriptor[];
  selectedWorkspacePath: string;
  selectedAgentId: string;
  selectedAssistantId?: string;
  strengthProfile: ModelStrengthProfile;
  selectedModelId: string;
  harnessMode: HarnessMode;
  permissionPolicy?: PermissionPolicy | null;
  webSearchMode?: WebSearchMode;
  executionPlane: ExecutionPlane;
  effortLevel: ProductEffortLevel;
  generationParams?: ModelGenerationParams;
  setDraftGenerationParams?: Dispatch<SetStateAction<ModelGenerationParams | undefined>>;
  quotesByScopeRef: MutableRefObject<Record<string, QuotedSnippet[]>>;
  imagesByScopeRef: MutableRefObject<Record<string, ComposerImageAttachment[]>>;
  documentsByScopeRef?: MutableRefObject<Record<string, ComposerDocumentAttachment[]>>;
  clearQuotes: (scopeSessionId?: string, onlyIds?: ReadonlyArray<string>) => void;
  clearImageAttachments: (scopeSessionId?: string, onlyIds?: ReadonlyArray<string>) => void;
  clearDocumentAttachments?: (scopeSessionId?: string, onlyIds?: ReadonlyArray<string>) => void;
  pendingApproval: PendingRuntimeApproval | null;
  pendingApprovals: PendingRuntimeApproval[];
  setPendingApprovals: Dispatch<SetStateAction<NativeApprovalMap>>;
  approvalSnapshotRef?: MutableRefObject<ApprovalSnapshotTracker>;
  submittingApprovalIdsRef?: MutableRefObject<Set<string>>;
  setActivePageState: Dispatch<SetStateAction<MainPageId>>;
  setSessions: Dispatch<SetStateAction<PersistentChatSession[]>>;
  markSessionHistoryComplete?: (sessionId: string, entryCount: number) => void;
  setStreamingRun: Dispatch<SetStateAction<ActiveStreamingRun | null>>;
  setLastRunAborted: Dispatch<SetStateAction<boolean>>;
  setLastRunOutcome?: Dispatch<SetStateAction<LastRunOutcome | undefined>>;
  setQueuedBySession: Dispatch<SetStateAction<Record<string, QueuedFollowUpItem[]>>>;
  setCheckpoints: Dispatch<SetStateAction<FileCheckpointRecord[]>>;
  setCompiledPrompt: Dispatch<SetStateAction<CompiledSystemPrompt | null>>;
  setActiveSessionId: (id: string) => void;
  enqueuePrompt: (text: string, targetSessionId?: string, images?: WireImageAttachment[], documents?: WireDocumentAttachment[]) => void;
  removeQueuedPrompt: (id: string) => void;
  pushToast: (message: string, actionLabel?: string, onAction?: () => void) => void;
  onOpenModelSettings?: () => void;
  refreshAgentHub: (force?: boolean) => Promise<void>;
  refreshBootstrap: () => Promise<unknown>;
  activeSessionIdRef: MutableRefObject<string>;
  promptCompileSeqRef?: MutableRefObject<number>;
  sessionsRef: MutableRefObject<PersistentChatSession[]>;
  streamingRunRef: MutableRefObject<ActiveStreamingRun | null>;
  activeCompareRunRef?: MutableRefObject<ActiveCompareRun | null>;
  reattachCompareGroup?: (params: ReattachCompareGroupParams) => Promise<boolean>;
  queuedBySessionRef: MutableRefObject<Record<string, QueuedFollowUpItem[]>>;
  runAbortRef: MutableRefObject<AbortController | null>;
  manualAbortedRef: MutableRefObject<boolean>;
  startingRunRef: MutableRefObject<boolean>;
  runEpochRef: MutableRefObject<number>;
  gatewayScopeSeqRef?: MutableRefObject<number>;
  activeRunSettledRef: MutableRefObject<Promise<void> | null>;
  deletedSessionIdsRef: MutableRefObject<Set<string>>;
  sendPromptRef: MutableRefObject<
    (overrideText?: string, targetSessionId?: string, opts?: SendPromptOptions) => Promise<boolean>
  >;
  commandsRef?: MutableRefObject<ReadonlyArray<{ id: string; body: string }>>;
  suggestedReplies?: boolean;
}

export function buildExpectedSteerRunConfig(params: {
  models: ModelDescriptor[];
  targetSession?: Pick<PersistentChatSession, 'modelId' | 'effort' | 'strengthProfile' | 'harnessMode'>;
  selectedModelId: string;
  effortLevel: ProductEffortLevel;
  fallbackModelId: string;
  strengthProfile: ModelStrengthProfile;
  harnessMode: HarnessMode;
  permissionPolicy?: PermissionPolicy | null;
}): ExpectedSteerRunConfig {
  const { modelId: runModelId, effort: runEffort } = resolveRunModelAndEffort({
    models: params.models,
    sessionModelId: params.targetSession?.modelId,
    sessionEffort: params.targetSession?.effort,
    selectedModelId: params.selectedModelId,
    effortLevel: params.effortLevel,
    fallbackModelId: params.fallbackModelId,
  });
  const runProfile = params.targetSession?.strengthProfile ?? params.strengthProfile;
  const runHarness = params.targetSession?.harnessMode ?? params.harnessMode;
  const runPermissionPolicy = params.permissionPolicy === 'plan' ? 'plan' : mapHarnessToPermissionPolicy(runHarness);
  return {
    ...(runModelId ? { modelId: runModelId } : {}),
    effort: runEffort,
    harnessMode: resolveStandaloneHarnessMode(runHarness, runProfile),
    permissionPolicy: runPermissionPolicy,
  };
}

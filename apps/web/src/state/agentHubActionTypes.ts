/**
 * Osmat — Type definitions for `useAgentHubActions.ts` (`agentHubActionTypes.ts`).
 * Author: Tanner
 */
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type {
  RemoteRunnerInfo,
  RemoteSessionInfo,
  RemoteTranscriptItem,
} from '../lib/agenthubRemoteClient';
import type { createIdempotencyGuard } from '../utils/experienceContinuity';
import type { createTimerBag } from './ephemeralStores';
import type {
  AgentHubControlPhase,
  GlobalRemoteApproval,
  GlobalRemoteQuestion,
  OptimisticRemotePrompt,
} from './agentHubFsm';
import type { ComposerPermission } from '../lib/composerPermissions';
import type { DraftScopeIdentity } from './useSharedDraft';

export interface ActiveRemoteTarget {
  runnerId: string;
  hubSessionId: string;
}

export interface LaunchWorkspaceOptions {
  agentType?: string;
  initialPrompt?: string;
  onOpen?: (runnerId: string, hubSessionId: string) => void;
  onPromptDispatched?: () => void;
  attachments?: SendRemotePromptOptions['attachments'];
  model?: string;
  effort?: string;
  permissionMode?: ComposerPermission;
}

export interface SendRemotePromptOptions {
  acquireControl?: boolean;
  expectedTurnId?: string;
  permissionMode?: ComposerPermission;
  model?: string;
  effort?: string;
  attachments?: Array<{
    name: string;
    media_type: string;
    encoding: 'base64' | 'utf8';
    data: string;
  }>;
  replaceOptimisticId?: string;
  onOptimisticFailed?: (optimisticId?: string) => void;
}

export interface UseAgentHubActionsParams {
  runners: RemoteRunnerInfo[];
  sessionsRef: MutableRefObject<RemoteSessionInfo[]>;
  navigationEpochRef: MutableRefObject<number>;
  connectionEpochRef?: MutableRefObject<number>;
  activeTargetRef?: MutableRefObject<ActiveRemoteTarget | null>;
  activeSession: RemoteSessionInfo | null;
  activeRunner: RemoteRunnerInfo | null;
  canonicalItems: readonly RemoteTranscriptItem[];
  optimisticPrompts: OptimisticRemotePrompt[];
  setOptimisticPrompts: Dispatch<SetStateAction<OptimisticRemotePrompt[]>>;
  setSessions: Dispatch<SetStateAction<RemoteSessionInfo[]>>;
  setActiveTarget: Dispatch<SetStateAction<ActiveRemoteTarget | null>>;
  setControlPhase: Dispatch<SetStateAction<AgentHubControlPhase>>;
  setGlobalApprovals: Dispatch<SetStateAction<Record<string, GlobalRemoteApproval>>>;
  setGlobalQuestions: Dispatch<SetStateAction<Record<string, GlobalRemoteQuestion>>>;
  refreshSnapshot: (opts?: { silent?: boolean; forceHello?: boolean }) => Promise<void>;
  refreshActiveHistory: (forceFull?: boolean, opts?: { background?: boolean }) => Promise<void>;
  idempotencyRef: MutableRefObject<ReturnType<typeof createIdempotencyGuard>>;
  timersRef: MutableRefObject<Pick<ReturnType<typeof createTimerBag>, 'schedule' | 'clearAll'>>;
  onToastRef: MutableRefObject<(message: string) => void>;
  migrateAttachments?: (fromTarget: ActiveRemoteTarget, toTarget: ActiveRemoteTarget) => void;
  draftScope?: DraftScopeIdentity;
  fallbackOsmatModels?: ReadonlyArray<{ id: string; displayName?: string; supportedEfforts?: ReadonlyArray<string> }>;
}

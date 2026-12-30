import type { InducedMobileSkill, MobileScenarioId } from './mobile.js';
import type { SkillShareBundle } from './round2.js';

/**
 * Osmat v1.0.0 (Milestone M4) Production Contracts:
 * 1. End-to-End Trace -> `[0, 1]` Compile -> Cross-Resolution Bounded Repair -> Sealed PII-Scrubbed Export
 * 2. Signed `hermes-mobile -> dev.tanner.osmat` Offline Migration Verifier (`local_only` + atomic alarms)
 * 3. AgentHub Remote Workstation ACP Relay & `hostGeneration` Epoch Takeover Verification
 */

export interface SimulatedAnchorDrift {
  stepIndex: number;
  driftedXNorm: number;
  driftedYNorm: number;
  dumpIdLabel: string;
  packageMismatch?: boolean;
}

export interface ReplayStepExecution {
  stepIndex: number;
  op: InducedMobileSkill['steps'][number]['op'];
  target: string;
  scaledX?: number;
  scaledY?: number;
  scaledEndX?: number;
  scaledEndY?: number;
  durationMs?: number;
  status:
    | 'executed_fast_path'
    | 'repaired_single_shot'
    | 'handed_off_cashier'
    | 'aborted_fail_closed';
  repairAttempted: boolean;
  repairedAnchor?: {
    xNorm: number;
    yNorm: number;
    dumpIdLabel: string;
  };
  detail: string;
}

export interface CrossResolutionReplayReport {
  ok: boolean;
  sourceResolution: string;
  targetResolution: string;
  repairBudgetMax: 1;
  repairsUsed: number;
  cashierHandoffTriggered: boolean;
  failClosedAborted: boolean;
  abortReason?: 'PACKAGE_MISMATCH_FAIL_CLOSED' | 'REPAIR_BUDGET_EXCEEDED';
  steps: ReplayStepExecution[];
}

export interface SealedSkillShareEnvelope {
  bundle: SkillShareBundle;
  cipherSuite: 'osmat-nip44-sim-hmac-sha256-v1';
  sealedEnvelope: string;
  payloadSha256: string;
}

export interface SkillPipelineClosedLoopResult {
  ok: boolean;
  inducedSkill: InducedMobileSkill;
  replay: CrossResolutionReplayReport;
  exportEnvelope?: SealedSkillShareEnvelope;
}

export interface ClosedLoopRequestInput {
  scenarioId?: MobileScenarioId;
  skillName?: string;
  targetPackage?: string;
  recordedWidth?: number;
  recordedHeight?: number;
  targetWidth?: number;
  targetHeight?: number;
  rawNotes?: string;
  maskPrivatePackage?: boolean;
  simulateDriftCount?: 0 | 1 | 2;
  simulatePackageMismatch?: boolean;
}

export interface MigrationBundleVerifyResult {
  ok: boolean;
  signatureVerified: boolean;
  sourcePackage: 'dev.tanner.hermesmobile';
  targetPackage: 'dev.tanner.osmat';
  alarmsPersistedBeforeSchedule: boolean;
  scheduledAlarmCount: number;
  importedNotificationsCount: number;
  allNotificationsLocalOnlyImmutable: boolean;
  duplicatePushSuppressedDuringTransition: boolean;
  handoffCompleted: boolean;
  detail: string;
}

export interface WorkstationRelayHandshakeResult {
  ok: boolean;
  runnerId: string;
  protocolVersion: 'acp-jsonrpc-2.0';
  hostGeneration: string;
  acpSessionId: string;
  stages: Array<{
    stage: 'initialize' | 'preview_readonly' | 'take_control' | 'session_prompt' | 'release_control';
    ok: boolean;
    detail: string;
  }>;
  staleGenerationRejected: boolean;
  streamedChunksCount: number;
  replyPreview: string;
}

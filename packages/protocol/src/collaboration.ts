/**
 * Multi-Agent Dual-Track Collaboration, Intent-CAS Arbitration, Worktree Slot & OSC 7501 Contracts (`collaboration.ts`).
 * Pure zero-dependency isomorphic TypeScript contracts shared by `@osmat/harness`, `@osmat/server`, and `@osmat/web`.
 * Author: Tanner
 */

export type CollabDispatchMode = 'readonly' | 'scoped_shared' | 'isolated_worktree';

export interface WriteScopeSpec {
  /** Relative glob patterns allowed for writes (e.g. `packages/harness/**`, `apps/web/src/components/Foo.tsx`). */
  allowGlobs: string[];
  /** Optional custom protected hotspot globs overriding defaults. */
  protectedHotspots?: string[];
  /** Explicit opt-in allowing writes to protected hotspot files even via wildcard globs. */
  allowHotspots?: boolean;
}

export interface CollabWriteLease {
  leaseId: string;
  runId: string;
  sessionId?: string;
  repoKey: string;
  workspacePath: string;
  slotId?: string;
  mode: CollabDispatchMode;
  /** True when created automatically for an ordinary chat without explicit collabMode/writeScope/slotId. */
  implicit?: boolean;
  agentLabel: string;
  taskTitle: string;
  intentSummary: string;
  writeScope: WriteScopeSpec;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface FileChangeLedgerEntry {
  id: string;
  repoKey: string;
  workspacePath?: string;
  relPath: string;
  prevHash: string;
  nextHash: string;
  authorRunId: string;
  authorSessionId?: string;
  authorLabel: string;
  taskTitle: string;
  intentSummary: string;
  additions: number;
  deletions: number;
  changedSummary?: string;
  createdAt: string;
}

export interface WorkspaceDecisionRecord {
  decisionId: string;
  repoKey: string;
  scopeGlobs: string[];
  summary: string;
  doNotRevert: boolean;
  authorRunId?: string;
  authorLabel?: string;
  createdAt: string;
}

export type ArbiterConflictCode =
  | 'READONLY_MODE'
  | 'OUT_OF_SCOPE'
  | 'HOTSPOT_PROTECTED'
  | 'STALE_READ_CONFLICT'
  | 'LEASE_SCOPE_OVERLAP'
  | 'DESTRUCTIVE_GIT_BLOCKED'
  | 'RESOURCE_LOCKED';

export interface ArbiterWriteCheckResult {
  allowed: boolean;
  code?: ArbiterConflictCode;
  reason?: string;
  recoveryInstruction?: string;
  conflictingEntries?: FileChangeLedgerEntry[];
  conflictingLeases?: CollabWriteLease[];
  currentDiskHash?: string;
}

export interface ResourceLockLease {
  lockKey: string;
  repoKey: string;
  resourceName: string;
  holderRunId: string;
  holderLabel: string;
  acquiredAt: string;
  expiresAt: string;
}

export type WorktreeSlotStatus =
  | 'creating'
  | 'active'
  | 'merging'
  | 'conflict'
  | 'merged'
  | 'removed'
  | 'error';

export interface WorktreeConflictIntent {
  relPath: string;
  summaries: string[];
}

export interface WorktreeSlotRecord {
  slotId: string;
  repoKey: string;
  mainRepoPath: string;
  worktreePath: string;
  branchName: string;
  baseBranch: string;
  taskTitle: string;
  intentSummary: string;
  ownerRunId?: string;
  ownerSessionId?: string;
  agentId?: string;
  status: WorktreeSlotStatus;
  portOffset: number;
  linkedNodeModules: boolean;
  copiedIncludes: string[];
  changedFiles: string[];
  additions: number;
  deletions: number;
  conflictFiles?: string[];
  conflictIntents?: WorktreeConflictIntent[];
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorktreeSlotDiffPayload {
  slotId: string;
  branchName: string;
  baseBranch: string;
  changedFiles: string[];
  additions: number;
  deletions: number;
  patch: string;
  truncated: boolean;
}

export interface WorktreeMergeResult {
  ok: boolean;
  slotId: string;
  mergedCommit?: string;
  baseBranch?: string;
  conflictFiles?: string[];
  conflictIntents?: WorktreeConflictIntent[];
  decisionRecorded?: WorkspaceDecisionRecord;
  cleanedUp: boolean;
  code?: string;
  error?: string;
}

export interface OverlapConflictHolder {
  kind: 'main' | 'worktree' | 'lease';
  id: string;
  label: string;
  branch?: string;
  intentSummary?: string;
}

export interface OverlapConflictAlert {
  relPath: string;
  severity: 'warning' | 'critical';
  holders: OverlapConflictHolder[];
}

export interface CollabRecommendation {
  recommendedMode: CollabDispatchMode;
  reason: string;
  activeWriterCount: number;
  conflictingRunIds: string[];
}

export type OscProgramStatusState = 'idle' | 'working' | 'done' | 'blocked' | 'error' | 'clear';
export type OscBlockedKind = 'permission' | 'question' | 'auth';

export interface OscProgramStatus {
  state: OscProgramStatusState;
  kind?: OscBlockedKind;
  progress?: number;
  id?: string;
  app?: string;
  title?: string;
  msg?: string;
}

export interface RepoCollabOverview {
  repoKey: string;
  repoRoot: string;
  isGitRepo: boolean;
  baseBranch?: string;
  mainDirtyFiles: string[];
  recommendation: CollabRecommendation;
  leases: CollabWriteLease[];
  slots: WorktreeSlotRecord[];
  overlaps: OverlapConflictAlert[];
  decisions: WorkspaceDecisionRecord[];
  recentChanges: FileChangeLedgerEntry[];
  resourceLocks: ResourceLockLease[];
  defaultHotspots: string[];
}

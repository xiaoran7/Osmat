import type { ExecutionPlane, ModelCapabilityTier, ReasoningEffort } from './model.js';
import type { RunErrorCode } from './run-error.js';
import type { WireDocumentAttachment, WireImageAttachment, WireThinkingBlock, WireTokenUsage, WireToolCall } from './m1.js';

/**
 * Adaptive Harness modes uniting Pi's Sovereign Minimalism with OMO's Heavy Guardrails & DAG.
 */
export const HARNESS_MODES = [
  'auto',           // Adaptive Router picks mode from (ModelCapabilityTier x TaskProfile)
  'pi-sovereign',   // Frontier minimal prompt, 4 core tools + model self-compaction (`context_checkpoint`)
  'omo-guarded',    // Weak/fast model stabilization: lean prompt + Hashline + Read-Lock + Circuit Breaker + Receipt
  'omo-dag',        // Complex multi-stage orchestration: Planner + Category Workers + Frontier DAG + Receipt Gate
] as const;

export type HarnessMode = (typeof HARNESS_MODES)[number];
export type ResolvedHarnessMode = Exclude<HarnessMode, 'auto'>;

export function isHarnessMode(value: unknown): value is HarnessMode {
  return HARNESS_MODES.some(mode => mode === value);
}

export type TaskCategory =
  | 'quick'
  | 'unspecified-low'
  | 'unspecified-high'
  | 'visual-engineering'
  | 'deep-low'
  | 'deep-high'
  | 'ultrabrain'
  | 'mobile-operator'
  | 'multimodal-looker';

export interface HarnessDecision {
  requestedMode: HarnessMode;
  resolvedMode: ResolvedHarnessMode;
  executionPlane: ExecutionPlane;
  recommendedEffort: ReasoningEffort;
  activeTools: string[];
  deferredTools: string[];
  enabledGuards: GuardrailId[];
  selfCompactionEnabled: boolean;
  hashlineEnabled: boolean;
  rationale: string[];
  cacheStrategy: 'transcript-incremental-system' | 'provider-ephemeral';
}

export type GuardrailId =
  | 'truncated-tool-reject'
  | 'hashline-anchor-edit'
  | 'read-before-write-lock'
  | 'repeat-call-circuit-breaker'
  | 'no-sleep-polling-guard'
  | 'boulder-todo-continuation'
  | 'announced-step-continuation'
  | 'claim-receipt-verifier'
  | 'multimodal-context-firewall'
  | 'financial-checkout-fence';

/**
 * Pi-inspired Append-Only Session Tree with incremental SystemMessage & Self-Compaction.
 */
export type SessionEntryKind =
  | 'system_delta'
  | 'user'
  | 'assistant'
  | 'tool_call'
  | 'tool_result'
  | 'compaction'
  | 'context_edit'
  | 'mode_handoff'
  | 'approval_gate';

export interface SystemPromptDelta {
  sectionsChanged: Record<string, string | null>;
  toolsAdded: string[];
  toolsRemoved: string[];
  cachePrefixPreserved: boolean;
  /** Tool-surface mode that produced this delta (`tiered` vs `full` snapshot). */
  toolSurfaceMode?: 'tiered' | 'full';
}

export interface CompactionPayload {
  trigger: 'model-self-checkpoint' | 'threshold-78pct' | 'threshold' | 'overflow-recovery' | 'manual';
  foldOnly?: boolean;
  goal: string;
  constraints: string[];
  /** Standing user rules in their original wording, oldest first. */
  userRules?: string[];
  /** Paths, URLs, versions and similar handles mentioned in compacted messages. */
  identifiers?: string[];
  done: string[];
  inProgress: string[];
  keyDecisions: string[];
  nextSteps: string[];
  readFiles: string[];
  modifiedFiles: string[];
  tokensBefore: number;
  tokensAfter: number;
  /** Tool JSON schema tokens included in `tokensBefore`/`tokensAfter` (undefined on legacy records). */
  toolSchemaTokens?: number;
  firstKeptEntryId: string | null;
}

export interface ContextEditPayload {
  targetEntryId: string;
  action: 'fold' | 'omit';
  foldedSummary?: string;
  savedTokens: number;
}

export interface HashlinePreview {
  filePath: string;
  lines: Array<{
    lineNumber: number;
    hash2: string;
    content: string;
    formatted: string; // e.g. "12#KP|export function run() {"
  }>;
}

export interface DagNodeState {
  id: string;
  title: string;
  category: TaskCategory;
  assignedModel: string;
  dependsOn: string[];
  status: 'pending' | 'ready' | 'running' | 'escalated' | 'completed' | 'failed' | 'skipped';
  residency: 'resident' | 'queued' | 'persisted_only';
  escalatedTo?: TaskCategory;
  summary?: string;
  durationMs?: number;
}

export interface ClaimReceiptCheck {
  claimDetected: boolean;
  verificationRanAfterLastEdit: boolean;
  lastEditEntryId?: string;
  lastVerifyCommand?: string;
  lastVerifyExitCode?: number;
  passed: boolean;
  message: string;
}

export interface SessionTreeEntry {
  /** Original workspace for dream evidence. null excludes this turn from future consolidation. */
  memoryWorkspace?: string | null;
  id: string;
  parentId: string | null;
  /** Optional parallel model comparison group identifier shared by sibling replies under one user turn. */
  compareGroupId?: string;
  timestamp: string;
  kind: SessionEntryKind;
  harnessMode: ResolvedHarnessMode;
  modelId?: string;
  title?: string;
  content?: string;
  thinking?: string;
  thinkingSignature?: string;
  redactedThinking?: string;
  thinkingBlocks?: WireThinkingBlock[];
  images?: WireImageAttachment[];
  documents?: WireDocumentAttachment[];
  toolCallId?: string;
  toolCalls?: WireToolCall[];
  toolName?: string;
  toolInput?: Record<string, unknown>;
  toolStatus?: 'running' | 'completed' | 'blocked' | 'failed';
  isError?: boolean;
  errorCode?: RunErrorCode;
  diffStat?: { additions: number; deletions: number; patch?: string };
  systemDelta?: SystemPromptDelta;
  compaction?: CompactionPayload;
  contextEdit?: ContextEditPayload;
  dagSnapshot?: DagNodeState[];
  receiptCheck?: ClaimReceiptCheck;
  tokenEstimate?: number;
  /** Optional provider-reported token usage persisted on assistant entries (e.g. compare cards). */
  usage?: WireTokenUsage;
  /** Optional time-to-first-token in milliseconds persisted on assistant entries. */
  ttftMs?: number;
}

export function estimateSessionEntryBytes(entry: SessionTreeEntry): number {
  let chars = (entry.content?.length ?? 0) + (entry.thinking?.length ?? 0)
    + (entry.thinkingSignature?.length ?? 0) + (entry.redactedThinking?.length ?? 0)
    + (entry.diffStat?.patch?.length ?? 0) + (entry.contextEdit?.foldedSummary?.length ?? 0);
  if (Array.isArray(entry.images)) for (const image of entry.images) chars += image?.dataBase64?.length ?? 0;
  if (Array.isArray(entry.documents)) for (const doc of entry.documents) {
    chars += (doc?.dataBase64?.length ?? 0) + (doc?.extractedText?.length ?? 0);
  }
  if (Array.isArray(entry.toolCalls)) for (const call of entry.toolCalls) chars += call?.inputJson?.length ?? 0;
  if (entry.toolInput && typeof entry.toolInput === 'object') {
    for (const value of Object.values(entry.toolInput)) if (typeof value === 'string') chars += value.length;
  }
  if (Array.isArray(entry.thinkingBlocks)) for (const block of entry.thinkingBlocks) {
    chars += block?.type === 'redacted_thinking'
      ? (block.data?.length ?? 0)
      : (block?.thinking?.length ?? 0) + (block?.signature?.length ?? 0) + (block?.thoughtSignature?.length ?? 0);
  }
  return 256 + chars * 2;
}

/**
 * Osmat v0.2 Deep-Dive Architectural Contracts:
 * 1. QuickJS-style `codemode` (.d.ts signature compiler + journaled batch execution)
 * 2. Durable `ToolPark` zero-memory signal suspension & gap-aware transcript windowing
 * 3. Android/Termux Survival Doctor & `SkillPiiScrubber` export sanitizer
 * 4. Windows Desktop Non-Focus-Stealing `TargetTraits` & 11-Stage Safety Gate
 * 5. `Kibitzer` Cache-Pinned Read-Only Memory Sidecar & Declarative Grammar Gate
 */

export interface CodemodeToolSpec {
  name: string;
  namespace: 'core' | 'mobile' | 'agenthub' | 'magpie' | 'mcp';
  description: string;
  inputType: string;  // e.g. "{ query: string; maxItems?: number }"
  outputType: string; // e.g. "Array<{ sku: string; priceYuan: number; weightGram: number }>"
  jsonSchemaBytes: number;
  replaySafety: 'safe' | 'unsafe';
}

export interface CodemodeDeclarationBundle {
  dtsSource: string;
  includedTools: string[];
  overflowTools: string[];
  overflowFooter: string;
  jsonSchemaTokens: number;
  dtsTokens: number;
  savingsPct: number;
}

export interface CodemodeJournalEntry {
  seq: number;
  toolName: string;
  argsPreview: string;
  replayedFromJournal: boolean;
  replaySafety: 'safe' | 'unsafe';
  durationMs: number;
  resultPreview: string;
  diffStat?: { additions: number; deletions: number };
}

export type CodemodePresetId = 'sku_unit_price_compare' | 'vscreen_scroll_anchor' | 'typo_proxy_guard';

export interface CodemodeExecutionResult {
  ok: boolean;
  engine?: 'quickjs-wasi' | 'preview-async-fn';
  wasmHeapLimitBytes?: number;
  wasmFingerprint?: string;
  interrupted?: boolean;
  presetId?: CodemodePresetId;
  executedCode?: string;
  consoleLogs?: string[];
  warmStartMs: number;
  totalDurationMs: number;
  journal: CodemodeJournalEntry[];
  finalOutput: string;
  errorHint?: string; // e.g. Levenshtein Proxy suggestion or stalled() deadlock diagnostic
  memoryTainted?: boolean;
  memoryTargets?: Array<'MEMORY.md' | 'USER.md'>;
  checkpoints?: import('./v2-product.js').FileCheckpointRecord[];
  telemetry: {
    classicReactTurns: number;
    classicContextTokens: number;
    classicEstimatedLatencyMs: number;
    codemodeTurns: 1;
    codemodeContextTokens: number;
    contextSavedPct: number;
    latencySavedPct: number;
  };
}

export interface MagpieDiscoveryResult {
  connected: boolean;
  endpoint: string;
  discoveredCount: number;
  fallbackUsed: boolean;
  note: string;
  models: import('./model.js').ModelDescriptor[];
}

export interface SessionSummaryItem {
  sessionId: string;
  title: string;
  modelId: string;
  resolvedMode: import('./harness.js').ResolvedHarnessMode;
  entryCount: number;
  updatedAt: string;
}

export interface ParkedRunTicket {
  parkId: string;
  runId: string;
  sessionId: string;
  wakeSignalKey: string;
  reason: 'strongbox_biometric' | 'cashier_handoff' | 'course_quiz_check' | 'desktop_owner_confirm';
  checkpointStep: number;
  replaySafety: 'safe' | 'unsafe';
  activeMemoryBytes: 0;
  status: 'parked' | 'resumed' | 'expired';
  parkedAt: string;
  expiresAt?: string;
  resumedAt?: string;
  signalPayload?: string;
}

export interface TranscriptWindowItem {
  seq: number;
  kind: 'entry' | 'gap';
  entryId?: string;
  summary?: string;
  gapAfterSeq?: number;
  gapUpToSeq?: number;
  coalescedDeltas?: number;
}

export interface TranscriptWindowSlice {
  sessionId: string;
  totalEntries: number;
  windowMin: number;
  windowMax: number;
  items: TranscriptWindowItem[];
  hasGap: boolean;
}

export interface AndroidDoctorReport {
  apkBudget: {
    legacyHermesApkMb: number;
    removedChaquopyMb: number;
    quickJsCodemodeMb: number;
    targetArm64ApkMb: number;
    reductionPct: number;
  };
  keepAliveArchitecture: 'loopback_fgs_cursor' | 'webview_js_fragile';
  checks: Array<{
    id:
      | 'webview_screenoff_isolation'
      | 'vivo_fast_freezer'
      | 'vscreen_keyguard_honesty'
      | 'termux_phantom_process'
      | 'termux_glibc_bionic';
    title: string;
    status: 'healthy' | 'action_required' | 'honest_boundary';
    detail: string;
    remediationCommand?: string;
  }>;
}

export interface PiiFinding {
  field: string;
  category: 'phone_cn' | 'email' | 'url_secret_token' | 'contact_handle' | 'private_package' | 'address_or_id';
  /** Kept empty on export so diagnostics cannot restore redacted data. */
  originalSnippet: string;
  replacement: string;
}

export interface SkillShareBundle {
  format: 'osmat.skill.share.v1';
  transportEnvelope: 'nip44_gift_wrap' | 'local_encrypted_file';
  skillName: string;
  exportedPackage: string;
  canRunImmediately: false;
  includesRawTraceOrCoords: false;
  sanitizedEntryChecks: string[];
  sanitizedNotes: string;
  findings: PiiFinding[];
  blockedHighRisk: boolean;
}

export type WindowsWindowClass =
  | 'Chrome_WidgetWin_1'
  | 'WinUIDesktopWin32WindowClass'
  | 'HwndWrapper'
  | 'CASCADIA_HOSTING_WINDOW_CLASS'
  | 'Win32ClassicDialog'
  | 'ProtectedVaultWindow';

export type WindowsActionKind = 'click' | 'type_text' | 'modifier_chord' | 'read_password';

export interface WindowsDesktopEvaluation {
  allowed: boolean;
  blockedStage?:
    | 'Gate4_ProtectedVaultOrUac'
    | 'Gate4_SelfSetPromptInjection'
    | 'Gate4_UnverifiedProcessIdentity'
    | 'Gate5_UipiIntegrityMismatch'
    | 'Gate7_PostedChordCorruption'
    | 'Gate7_SilentDropFramework';
  selectedRoute:
    | 'L0_CDP_DOM_Ref'
    | 'L1_UIA_InvokePattern_PrintWindow'
    | 'L2_Foreground_TwoHopBarrier_SendInput'
    | 'BLOCKED_FAIL_CLOSED';
  twoHopBarrierRequired: boolean;
  floorJobIsolation: 'JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE (no BREAKAWAY_OK, windowsHide=true)';
  auditLogPolicy: 'length_and_sha256' | 'password_zero_hash_length_only';
  explanation: string;
}

export interface KibitzerMemoryEvaluation {
  accepted: boolean;
  pinnedCommitSha: string;
  promptCachePreserved: boolean;
  injectedLinesCount: number;
  within200LineCap: boolean;
  humanRuleImmutable: boolean;
  rejectionReason?:
    | 'empty_nudge_text'
    | 'imperative_command_detected'
    | 'second_person_address_detected'
    | 'exceeds_200_line_cap'
    | 'human_agreement_mutation_blocked';
  rewrittenSuggestion?: string;
}

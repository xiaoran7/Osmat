import type { CompactionPayload, ContextEditPayload, DagNodeState, GuardrailId, HarnessMode, ResolvedHarnessMode, SessionTreeEntry } from './harness.js';
import type { WireTokenUsage, WireUserMessage } from './m1.js';
import type { ExecutionPlane, ReasoningEffort } from './model.js';

/**
 * Osmat v2.0.0 Production Core Contracts:
 * 1. 3-Tier Session-Frozen System Prompt (`stable` / `context` / `volatile`)
 * 2. Bounded Dual-File Declarative Memory (`MEMORY.md` + `USER.md`) & Skills Hub (`SKILL.md`)
 * 3. Persistent Chat Sessions, File Diff Checkpoints, Multi-Engine Terminal & Live Host Capabilities
 * 4. Pluggable 19-Tool Host Handlers & Real-Time `RunStreamSseEvent` Discriminated Union
 * Author: Tanner
 */

export type PromptLayerId = 'stable' | 'context' | 'volatile';

export interface CompiledPromptLayer {
  id: PromptLayerId;
  title: string;
  content: string;
  tokenEstimate: number;
  cachePinned: boolean;
}

export const MODEL_STRENGTH_PROFILES = ['auto', 'strong-pi', 'weak-omo'] as const;
export type ModelStrengthProfile = (typeof MODEL_STRENGTH_PROFILES)[number];

export function isModelStrengthProfile(value: unknown): value is ModelStrengthProfile {
  return MODEL_STRENGTH_PROFILES.some(profile => profile === value);
}

export type PromptTierArchitecture = 'pi-strong' | 'omo-weak';

export interface TieredArchitectureSummary {
  architecture: PromptTierArchitecture;
  strengthProfile: ModelStrengthProfile;
  coreTools: string[];
  guardedOrDeferredTools: string[];
  guardrails: string[];
}

export interface CompiledPromptToolDescriptor {
  name: string;
  description: string;
}

export interface FrozenMemorySnapshot {
  memoryEntries: string[];
  userEntries: string[];
  memoryLimit: number;
  userLimit: number;
}

export interface FrozenRuntimeSnapshot {
  platform?: ProductHostCapabilities['platform'];
  executionPlane: ExecutionPlane;
  enabledGuards: GuardrailId[];
  gitDirtyCount?: number;
  shizuku?: NativeShizukuLiveStatus;
  termux?: NativeTermuxLiveStatus;
  desktopDriverAvailable?: boolean;
  adbDevicesCount?: number;
}

export interface CompiledSystemPrompt {
  layers: CompiledPromptLayer[];
  combinedText: string;
  systemBlocks: string[];
  totalTokens: number;
  toolSchemaTokens?: number;
  stablePrefixHash: string;
  configurationHash?: string;
  cachePrefixPreserved: boolean;
  compiledAt: string;
  activeSkillIds: string[];
  activeToolNames: string[];
  deferredToolNames?: string[];
  registeredTools?: CompiledPromptToolDescriptor[];
  tierArchitecture?: PromptTierArchitecture;
  tierSummary?: TieredArchitectureSummary;
  frozenMemorySnapshot?: FrozenMemorySnapshot;
  frozenRuntimeSnapshot?: FrozenRuntimeSnapshot;
}

export type MemoryTargetFile = 'MEMORY.md' | 'USER.md';

export interface DeclarativeMemoryState {
  memoryEntries: string[];
  userEntries: string[];
  memoryChars: number;
  memoryLimit: number;
  userChars: number;
  userLimit: number;
  updatedAt: string;
}

export interface MemoryMutationResult {
  ok: boolean;
  action: 'read' | 'add' | 'patch' | 'remove';
  target: MemoryTargetFile;
  entries: string[];
  charsUsed: number;
  charLimit: number;
  redactedCount: number;
  warnings: string[];
  closestMatch?: string;
  error?: string;
  state: DeclarativeMemoryState;
}

export type SkillCategory = 'mobile' | 'code' | 'desktop' | 'devops' | 'custom';

export type SkillScanStatus = 'clean' | 'warn' | 'blocked';

export interface SkillScanReport {
  status: SkillScanStatus;
  findings: string[];
}

export type SkillSource = 'builtin' | 'global' | 'project';

export interface SkillDocument {
  id: string;
  name: string;
  category: SkillCategory;
  summary: string;
  enabled: boolean;
  autoLoad: boolean;
  builtin: boolean;
  source?: SkillSource;
  /** Folder on disk holding the skill's scripts and reference files. */
  directory?: string;
  requiresTools: string[];
  content: string;
  contentTokenEstimate?: number;
  scanStatus: SkillScanStatus;
  scanFindings: string[];
  updatedAt: string;
}

export type TodoChecklistStatus = 'pending' | 'in_progress' | 'completed';

export interface TodoChecklistItem {
  id: string;
  title: string;
  status: TodoChecklistStatus;
}

export interface FileCheckpointRecord {
  checkpointId: string;
  sessionId: string;
  workspacePath?: string;
  filePath: string;
  existedBefore: boolean;
  /** Absent on legacy checkpoints where deletion and writing an empty file were indistinguishable. */
  existsAfter?: boolean;
  beforeContent: string;
  afterContent: string;
  additions: number;
  deletions: number;
  diffPatch: string;
  diffDeferred?: boolean;
  createdAt: string;
  rolledBack: boolean;
}

export const ESTIMATED_TOKENS_PER_IMAGE = 1024;

export function estimateTextTokens(text: string | undefined): number {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjk++;
  }
  return Math.ceil(cjk * 0.72 + (text.length - cjk) / 3.8);
}

export interface PersistentChatSession {
  sessionId: string;
  title: string;
  pinned: boolean;
  archived: boolean;
  workspaceLabel: string;
  workspacePath?: string;
  agentId?: string;
  strengthProfile?: ModelStrengthProfile;
  modelId: string;
  effort?: ReasoningEffort | '';
  harnessMode: HarnessMode;
  executionPlane: ExecutionPlane;
  createdAt: string;
  updatedAt: string;
  entries: SessionTreeEntry[];
  todos: TodoChecklistItem[];
  activeLeafId?: string | null;
  allowedTools?: string[];
  parentSessionId?: string;
  branchedFromEntryId?: string;
}

export type TerminalEngineKind = 'host-shell' | 'builtin-shell' | 'shizuku-shell' | 'termux';

export interface TerminalExecRequest {
  engine?: TerminalEngineKind;
  command: string;
  cwd?: string;
  timeoutMs?: number;
}

export interface TerminalExecResult {
  ok: boolean;
  engine: TerminalEngineKind;
  cwd: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
}

export interface NativeShizukuLiveStatus {
  installed: boolean;
  binderAlive: boolean;
  permissionGranted: boolean;
  serviceBound: boolean;
  uid: number;
  version: number;
  armed: boolean;
  displayMode: 'main_screen' | 'virtual_display';
  virtualDisplayId: number | null;
  lastError: string | null;
}

export interface NativeTermuxLiveStatus {
  installed: boolean;
  runCommandGranted: boolean;
  prefixAccessible: boolean;
  builtinShellReady: boolean;
  lastError: string | null;
}

export interface ProductHostCapabilities {
  platform: 'windows' | 'android' | 'linux' | 'browser';
  workspaceRoot: string;
  gitBranch?: string;
  gitDirtyCount?: number;
  shizuku?: NativeShizukuLiveStatus;
  termux?: NativeTermuxLiveStatus;
  desktopDriverAvailable?: boolean;
  adbDevicesCount?: number;
}

export interface GrepSearchMatch {
  path: string;
  line: number;
  text: string;
}

export interface CodeOutlineSymbol {
  name: string;
  kind: 'function' | 'class' | 'interface' | 'type' | 'enum' | 'method' | 'const' | 'struct' | 'trait' | 'impl';
  line: number;
  endLine?: number;
  exported?: boolean;
  signature?: string;
}

export interface SymbolSearchHit {
  path: string;
  name: string;
  kind: CodeOutlineSymbol['kind'];
  line: number;
  exported?: boolean;
  signature?: string;
}

export interface PhoneScreenElementNode {
  index: number;
  label: string;
  role?: string;
  bounds?: string;
  clickable?: boolean;
  editable?: boolean;
}

export interface PhoneScreenLaunchResult {
  ok: boolean;
  packageName: string;
  displayMode: 'main_screen' | 'virtual_display';
  displayId?: number;
  status?: string;
  hint?: string;
  [key: string]: unknown;
}

export interface PhoneScreenObserveResult {
  ok: boolean;
  displayId?: number;
  foregroundPackage?: string;
  foregroundTitle?: string;
  elements?: PhoneScreenElementNode[];
  screenshotBase64?: string;
  cashierDetected?: boolean;
  statusBanner?: string;
  [key: string]: unknown;
}

export type PhoneScreenActCode =
  | 'OK'
  | 'NOT_FOUND'
  | 'STALE_ELEMENT'
  | 'USER_UNLOCK_REQUIRED'
  | 'SHIZUKU_DISARMED'
  | 'CASHIER_HARD_FENCE_BLOCKED'
  | 'EXECUTION_FAILED';

export interface PhoneScreenActResult {
  ok: boolean;
  recoverable?: boolean;
  code?: PhoneScreenActCode | string;
  hint?: string;
  executedActions?: string[];
  displayId?: number;
  uiSummary?: string;
  cashierBlocked?: boolean;
  [key: string]: unknown;
}

export type AndroidMediaControlAction =
  | 'status'
  | 'play_pause'
  | 'next'
  | 'previous'
  | 'volume_up'
  | 'volume_down';

export interface AndroidMediaControlResult {
  ok: boolean;
  action: AndroidMediaControlAction;
  playing?: boolean;
  app?: string;
  trackTitle?: string;
  volumePct?: number;
  detail?: string;
  [key: string]: unknown;
}

export type DesktopInspectAction = 'list_windows' | 'inspect_uia' | 'capture_window';

export type DesktopActAction =
  | 'focus_window'
  | 'invoke_uia'
  | 'set_value_uia'
  | 'click_point'
  | 'scroll_point'
  | 'drag_point'
  | 'send_keys';

export interface WebSearchHit {
  title: string;
  url: string;
  snippet: string;
}

export interface WebSearchResult {
  ok: boolean;
  query: string;
  results: WebSearchHit[];
  error?: string;
}

export interface WebFetchResult {
  ok: boolean;
  url: string;
  status?: number;
  contentType?: string;
  content: string;
  truncated?: boolean;
  error?: string;
  [key: string]: unknown;
}

export interface PromptCachePort {
  get(sessionId: string, branchKey?: string): CompiledSystemPrompt | undefined;
  set(sessionId: string, prompt: CompiledSystemPrompt, branchKey?: string): void;
  has(sessionId: string, branchKey?: string): boolean;
  invalidate(sessionId: string, branchKey?: string): boolean;
  invalidateAll?(): void;
  getLastPrefixHash?(sessionId: string, branchKey?: string): string | undefined;
  advanceBranchKey?(
    sessionId: string,
    fromBranchKey: string,
    toBranchKey: string,
    opts?: { keepFrom?: boolean },
  ): boolean;
}

export interface DeclarativeMemoryStorePort {
  getState(): DeclarativeMemoryState;
  mutate(params: {
    action: 'read' | 'add' | 'patch' | 'remove';
    target: MemoryTargetFile;
    content?: string;
    oldText?: string;
  }): MemoryMutationResult;
}

export interface SkillsRegistryPort {
  list(): SkillDocument[];
  view(id: string): SkillDocument | undefined;
  create(input: {
    id?: string;
    name: string;
    category?: SkillCategory;
    summary: string;
    content: string;
    autoLoad?: boolean;
    enabled?: boolean;
    requiresTools?: string[];
  }): { ok: boolean; skill?: SkillDocument; scanStatus?: SkillScanStatus; scanFindings?: string[]; error?: string };
  patch(
    id: string,
    patch: Partial<
      Pick<SkillDocument, 'name' | 'summary' | 'content' | 'category' | 'autoLoad' | 'enabled' | 'requiresTools'>
    >
  ): { ok: boolean; skill?: SkillDocument; scanStatus?: SkillScanStatus; scanFindings?: string[]; error?: string };
  delete(id: string): { ok: boolean; error?: string };
  toggle(id: string, enabled: boolean): { ok: boolean; skill?: SkillDocument; error?: string };
}

export interface ExtendedHostToolHandlers {
  globFiles?: (params: {
    pattern: string;
    subPath?: string;
    signal?: AbortSignal;
  }) => Promise<string[] | { files: string[]; [key: string]: unknown }>;
  grepSearch?: (params: {
    query: string;
    isRegex?: boolean;
    subPath?: string;
    maxResults?: number;
    signal?: AbortSignal;
  }) => Promise<GrepSearchMatch[] | { matches: GrepSearchMatch[]; truncated?: boolean; [key: string]: unknown }>;
  codeOutline?: (params: {
    path: string;
  }) => Promise<{ ok: boolean; path: string; language?: string; totalLines?: number; symbols: CodeOutlineSymbol[]; error?: string }>;
  symbolSearch?: (params: {
    query: string;
    subPath?: string;
    maxResults?: number;
    signal?: AbortSignal;
  }) => Promise<{ ok: boolean; query: string; hits: SymbolSearchHit[]; truncated?: boolean; error?: string }>;
  execTermux?: (request: TerminalExecRequest) => Promise<TerminalExecResult>;
  phoneScreenLaunch?: (params: {
    packageName: string;
    displayMode?: 'main_screen' | 'virtual_display';
  }) => Promise<PhoneScreenLaunchResult | Record<string, unknown>>;
  phoneScreenObserve?: (params: {
    displayId?: number;
    includeScreenshot?: boolean;
  }) => Promise<PhoneScreenObserveResult | Record<string, unknown>>;
  phoneScreenAct?: (params: {
    actions: string[];
    displayId?: number;
  }) => Promise<PhoneScreenActResult>;
  androidMediaControl?: (params: {
    action: AndroidMediaControlAction;
  }) => Promise<AndroidMediaControlResult | Record<string, unknown>>;
  desktopInspect?: (params: {
    action: DesktopInspectAction;
    hwnd?: string;
  }) => Promise<Record<string, unknown>>;
  desktopAct?: (params: {
    action: DesktopActAction;
    hwnd: string;
    refId?: string;
    automationId?: string;
    name?: string;
    value?: string;
    x?: number;
    y?: number;
    toX?: number;
    toY?: number;
    deltaY?: number;
    deltaX?: number;
    button?: 'left' | 'right' | 'double';
    keys?: string;
    mode?: 'text' | 'hotkey';
  }) => Promise<Record<string, unknown>>;
  webFetch?: (params: {
    url: string;
    maxChars?: number;
    signal?: AbortSignal;
  }) => Promise<WebFetchResult>;
  webSearch?: (params: {
    query: string;
    maxResults?: number;
  }) => Promise<WebSearchResult>;
  onTodoUpdate?: (todos: TodoChecklistItem[]) => void;
  onCheckpointCreated?: (checkpoint: FileCheckpointRecord) => void;
  onMemoryMutated?: (state: DeclarativeMemoryState, target?: MemoryTargetFile) => void;
  onSkillMutated?: (skills: SkillDocument[]) => void;
  drainSteerMessages?: () => WireUserMessage[];
}

export type RunStreamSseEvent =
  | {
      type: 'run_start';
      runId?: string;
      sessionId: string;
      userEntryId?: string;
      modelId: string;
      resolvedMode: ResolvedHarnessMode;
      executionPlane: ExecutionPlane;
      timestamp: string;
    }
  | {
      type: 'prompt_compiled';
      sessionId: string;
      prompt: CompiledSystemPrompt;
      fromCache: boolean;
    }
  | {
      type: 'turn_start';
      sessionId: string;
      turn: number;
    }
  | {
      type: 'thinking_delta';
      sessionId: string;
      turn: number;
      delta: string;
    }
  | {
      type: 'text_delta';
      sessionId: string;
      turn: number;
      delta: string;
    }
  | {
      type: 'tool_start';
      sessionId: string;
      turn: number;
      entryId?: string;
      toolCallId: string;
      toolName: string;
      input: Record<string, unknown>;
    }
  | {
      type: 'tool_output_delta';
      sessionId: string;
      turn: number;
      toolCallId: string;
      toolName: string;
      stream: 'stdout' | 'stderr';
      delta: string;
    }
  | {
      type: 'tool_end';
      sessionId: string;
      turn: number;
      entryId?: string;
      tokenEstimate?: number;
      toolCallId: string;
      toolName: string;
      status: 'completed' | 'blocked' | 'failed';
      isError: boolean;
      recoverable?: boolean;
      outputPreview: string;
      durationMs: number;
    }
  | {
      type: 'todo_update';
      sessionId: string;
      todos: TodoChecklistItem[];
    }
  | {
      type: 'dag_update';
      sessionId: string;
      nodes: DagNodeState[];
    }
  | {
      type: 'checkpoint_created';
      sessionId: string;
      checkpoint: FileCheckpointRecord;
    }
  | {
      type: 'compaction_done';
      sessionId: string;
      trigger: CompactionPayload['trigger'];
      tokensBefore: number;
      tokensAfter: number;
      summary: string;
      compaction?: CompactionPayload;
      edits?: ContextEditPayload[];
    }
  | {
      type: 'approval_needed';
      sessionId: string;
      turn: number;
      approvalId?: string;
      toolCallId: string;
      toolName: string;
      input?: Record<string, unknown>;
      risk?: 'medium' | 'high' | 'critical';
      code: string;
      reason: string;
    }
  | {
      type: 'approval_resolved';
      sessionId: string;
      turn: number;
      approvalId?: string;
      toolCallId: string;
      toolName: string;
      approved: boolean;
    }
  | {
      type: 'steer_applied';
      sessionId: string;
      turn: number;
      messages: string[];
    }
  | {
      type: 'run_done';
      sessionId: string;
      turnsExecuted: number;
      resolvedModel: string;
      usage: WireTokenUsage;
      lastTurnUsage?: WireTokenUsage;
    }
  | {
      type: 'run_error';
      sessionId: string;
      turn: number;
      message: string;
      code?: string;
      aborted?: boolean;
    };

// ============================================================================
// Embedded AgentHub CLI Agent Discovery, Process Manager & Workspace Contracts
// ============================================================================

export type EmbeddedAgentKind = 'builtin' | 'native-cli' | 'acp-plugin';

export interface EmbeddedAgentDescriptor {
  id: string;
  label: string;
  kind: EmbeddedAgentKind;
  binary?: string;
  resolvedPath?: string;
  available: boolean;
  launchable: boolean;
  version?: string;
  description: string;
  reason?: string;
}

export type ManagedProcessExecutionState =
  | 'idle'
  | 'running'
  | 'awaiting_permission'
  | 'releasing_control'
  | 'released'
  | 'error';

export interface ManagedCliProcess {
  processId: string;
  hubSessionId: string;
  runnerId: string;
  agentId: string;
  agentLabel: string;
  pid: number | null;
  workspacePath: string;
  workspaceLabel: string;
  executionState: ManagedProcessExecutionState;
  controlConnected: boolean;
  memoryMb: number | null;
  startedAt: string;
  lastActiveAt: string;
  commandPreview: string;
}

export interface WorkspaceDirectoryEntry {
  id: string;
  path: string;
  label: string;
  isGitRepo?: boolean;
  gitBranch?: string;
  gitDirtyCount?: number;
  gitAhead?: number;
  gitBehind?: number;
  gitRepoName?: string;
  gitLastCommitHash?: string;
  gitLastCommitSubject?: string;
  exists: boolean;
}

export interface WorkspaceBrowseEntry {
  name: string;
  path: string;
  hasChildren: boolean;
  isGitRepo?: boolean;
}

export interface WorkspaceBrowseResult {
  ok: boolean;
  error?: string;
  message?: string;
  currentPath: string;
  parentPath: string | null;
  roots: string[];
  entries: WorkspaceBrowseEntry[];
}

export interface WorkspaceTreeFileItem {
  path: string;
  name: string;
  isDir: boolean;
  sizeBytes: number;
  updatedAt: string;
}

export type LocalIntegrationId = 'magpie' | 'ccs';

export interface LocalIntegrationProviderSummary {
  appType: string;
  id: string;
  name: string;
  baseUrlHost: string;
  hasApiKey: boolean;
  isCurrent: boolean;
  modelHint?: string;
}

export interface LocalIntegrationCandidate {
  id: LocalIntegrationId;
  name: string;
  installed: boolean;
  running: boolean;
  alreadyConnected: boolean;
  version?: string;
  endpointUrl?: string;
  modelsCount?: number;
  summary: string;
  canConnectProxy: boolean;
  canImportProvider?: boolean;
  providers?: LocalIntegrationProviderSummary[];
}

export interface LocalIntegrationsDiscoveryResult {
  ok: boolean;
  checkedAt: string;
  items: LocalIntegrationCandidate[];
}

export interface LocalIntegrationConnectResult {
  ok: boolean;
  target: LocalIntegrationId;
  connectedEndpoint?: string;
  modelsCount?: number;
  defaultModelId?: string;
  magpiePluginEnabled?: boolean;
  message: string;
  error?: string;
}

export interface FcmRegisteredDeviceSummary {
  id: string;
  deviceName: string;
  platform: string;
  appVersion?: string;
  tokenPreview: string;
  updatedAt: string;
}

export interface FcmPushStatusResponse {
  ok: boolean;
  configured: boolean;
  projectId?: string;
  clientEmail?: string;
  serviceAccountSource?: 'explicit' | 'env' | 'osmat-home' | 'agenthub-home' | 'none';
  deviceCount: number;
  devices: FcmRegisteredDeviceSummary[];
  channelId: string;
}

export interface FcmPushSendResult {
  ok: boolean;
  sent: number;
  failed: number;
  pruned: number;
  suppressedByPcActive?: boolean;
  skippedReason?: 'pc_active' | 'deduplicated';
  message: string;
  error?: string;
}

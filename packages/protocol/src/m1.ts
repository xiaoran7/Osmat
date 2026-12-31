import type { GatewayModelAdapter } from './gateway-adapter.js';
import type { HarnessDecision, SessionTreeEntry } from './harness.js';
import type { AgentHookRunner } from './hooks.js';
import type { ModelDescriptor, ReasoningEffort, WireProtocol } from './model.js';
import type { OsmatDiyProfile } from './plugin.js';
import type { CodemodeExecutionResult } from './round2.js';
import type {
  CompiledSystemPrompt,
  DeclarativeMemoryState,
  DeclarativeMemoryStorePort,
  ExtendedHostToolHandlers,
  FileCheckpointRecord,
  ModelStrengthProfile,
  ProductHostCapabilities,
  PromptCachePort,
  RunStreamSseEvent,
  SkillDocument,
  SkillsRegistryPort,
  TodoChecklistItem,
} from './v2-product.js';

/**
 * Osmat v0.4.0 (Milestone M1) Shared Contracts:
 * 1. Multi-Protocol Wire Streaming (`/v1/messages`, `/v1/responses`, `/v1/chat/completions`)
 * 2. Jailed Local Workspace `*Operations` (`readFile`, `writeFile`, `editFile`, `execShell`, `listFiles`)
 * 3. Pluggable QuickJS-WASI Codemode Runner & Multi-Turn Adaptive Agent Loop
 */

export interface WireToolSchema {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export interface WireToolCall {
  id: string;
  name: string;
  inputJson: string;
  input: Record<string, unknown>;
  parseError?: string;
  thoughtSignature?: string;
}

export type WireThinkingBlock =
  | {
      type: 'thinking';
      thinking: string;
      signature?: string;
      thoughtSignature?: string;
      reasoningDetail?: Record<string, unknown>;
      reasoningDetailOrigin?: string;
    }
  | {
      type: 'redacted_thinking';
      data: string;
      reasoningDetail?: Record<string, unknown>;
      reasoningDetailOrigin?: string;
    };

export const MAX_IMAGE_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_IMAGE_TOTAL_BYTES = 20 * 1024 * 1024;
export const MAX_DOCUMENT_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_DOCUMENT_TOTAL_BYTES = 20 * 1024 * 1024;
export const MAX_RUN_BODY_BYTES = 32 * 1024 * 1024;
export const MAX_EXTRACT_DOCUMENT_BYTES = 16 * 1024 * 1024;
export const MAX_EXTRACTED_DOCUMENT_CHARS = 48_000;
export const MAX_REMOTE_ATTACHMENT_BYTES = 6 * 1024 * 1024;
export const MAX_REMOTE_COMMAND_BYTES = 10 * 1024 * 1024;

export interface WireImageAttachment {
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  dataBase64: string;
  name?: string;
}

export interface WireDocumentAttachment {
  mediaType: 'application/pdf';
  dataBase64: string;
  name?: string;
  /** Optional bounded extracted text used as fallback on text-only models or OpenAI Chat Completions. */
  extractedText?: string;
}

export type PermissionPolicy = 'auto' | 'full' | 'strict' | 'plan';

export function isPermissionPolicy(value: unknown): value is PermissionPolicy {
  return value === 'auto' || value === 'full' || value === 'strict' || value === 'plan';
}

export type AutoApproveCategory =
  | 'readOnlyFiles'
  | 'workspaceEdits'
  | 'safeShellCommands'
  | 'webAccess'
  | 'mcpTools';

export interface AutoApproveSettings {
  readOnlyFiles: boolean;
  workspaceEdits: boolean;
  safeShellCommands: boolean;
  webAccess: boolean;
  mcpTools: boolean;
}

export const DEFAULT_AUTO_APPROVE_SETTINGS: Readonly<AutoApproveSettings> = {
  readOnlyFiles: true,
  workspaceEdits: true,
  safeShellCommands: true,
  webAccess: true,
  mcpTools: true,
};

export function normalizeAutoApproveSettings(
  raw: unknown,
  fallback: Readonly<AutoApproveSettings> = DEFAULT_AUTO_APPROVE_SETTINGS,
): AutoApproveSettings {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
  return {
    readOnlyFiles: typeof src.readOnlyFiles === 'boolean' ? src.readOnlyFiles : fallback.readOnlyFiles,
    workspaceEdits: typeof src.workspaceEdits === 'boolean' ? src.workspaceEdits : fallback.workspaceEdits,
    safeShellCommands: typeof src.safeShellCommands === 'boolean' ? src.safeShellCommands : fallback.safeShellCommands,
    webAccess: typeof src.webAccess === 'boolean' ? src.webAccess : fallback.webAccess,
    mcpTools: typeof src.mcpTools === 'boolean' ? src.mcpTools : fallback.mcpTools,
  };
}

export interface ToolApprovalRequest {
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
  code: string;
  reason: string;
  risk: 'medium' | 'high' | 'critical';
}

export interface ToolApprovalDecision {
  approved: boolean;
  allowInSession?: boolean;
  reason?: string;
}

export interface WireUserMessage {
  role: 'user';
  content: string;
  images?: WireImageAttachment[];
  documents?: WireDocumentAttachment[];
  /** Local queue receipt, stripped before model dispatch. */
  steerId?: string;
}

export type WireConversationMessage =
  | WireUserMessage
  | {
      role: 'assistant';
      content: string;
      thinking?: string;
      thinkingSignature?: string;
      redactedThinking?: string;
      thinkingBlocks?: WireThinkingBlock[];
      toolCalls?: WireToolCall[];
    }
  | {
      role: 'tool_result';
      toolCallId: string;
      toolName: string;
      content: string;
      isError?: boolean;
      images?: WireImageAttachment[];
    };

export type WireStopReason = 'end_turn' | 'tool_use' | 'length' | 'error';

export interface ContextPolicy {
  thresholdPct?: number;
  keepRecentTurns?: number;
}

export function parseContextPolicy(raw: unknown): ContextPolicy {
  const { thresholdPct, keepRecentTurns } = (raw ?? {}) as ContextPolicy;
  return {
    ...(thresholdPct === 0 || (Number.isInteger(thresholdPct) && thresholdPct! >= 10 && thresholdPct! <= 100)
      ? { thresholdPct } : {}),
    ...(Number.isInteger(keepRecentTurns) && keepRecentTurns! >= 1 && keepRecentTurns! <= 20 ? { keepRecentTurns } : {}),
  };
}

export interface WireTokenUsage {
  inputTokens: number;
  outputTokens: number;
  /** Total prompt tokens including cache hits and cache writes across all protocols. */
  totalInputTokens?: number;
  /** Total prompt tokens for turns that reported cache usage, including cache hits and writes. */
  cacheInputTokens?: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** False when the provider omitted usage metadata or the turn failed before reporting usage. */
  reported?: boolean;
}

export type WireStreamEvent =
  | { type: 'thinking_delta'; delta: string }
  | { type: 'text_delta'; delta: string }
  | { type: 'tool_call_ready'; call: WireToolCall }
  | { type: 'usage'; usage: WireTokenUsage }
  | {
      type: 'done';
      stopReason: WireStopReason;
      resolvedModel?: string;
      resolvedProvider?: string;
      ttftMs: number;
      usage: WireTokenUsage;
    }
  | { type: 'error'; message: string; statusCode?: number };

export interface ModelGenerationParams {
  temperature?: number;
  topP?: number;
  maxOutputTokens?: number;
}

export const GENERATION_TEMPERATURE_MIN = 0;
export const GENERATION_TEMPERATURE_MAX = 2;
export const GENERATION_TOP_P_MIN = 0;
export const GENERATION_TOP_P_MAX = 1;
export const GENERATION_MAX_OUTPUT_TOKENS_MIN = 1;

export type GenerationParamsValidationResult =
  | { ok: true; value: ModelGenerationParams | undefined }
  | { ok: false; field: string; message: string };

export function validateGenerationParams(raw: unknown): GenerationParamsValidationResult {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, field: 'generationParams', message: 'generationParams must be a plain object.' };
  }
  const src = raw as Record<string, unknown>;
  const out: ModelGenerationParams = {};
  if (src.temperature !== undefined && src.temperature !== null) {
    if (
      typeof src.temperature !== 'number' ||
      !Number.isFinite(src.temperature) ||
      src.temperature < GENERATION_TEMPERATURE_MIN ||
      src.temperature > GENERATION_TEMPERATURE_MAX
    ) {
      return {
        ok: false,
        field: 'generationParams.temperature',
        message: `temperature must be a finite number between ${GENERATION_TEMPERATURE_MIN} and ${GENERATION_TEMPERATURE_MAX}.`,
      };
    }
    out.temperature = src.temperature;
  }
  if (src.topP !== undefined && src.topP !== null) {
    if (
      typeof src.topP !== 'number' ||
      !Number.isFinite(src.topP) ||
      src.topP < GENERATION_TOP_P_MIN ||
      src.topP > GENERATION_TOP_P_MAX
    ) {
      return {
        ok: false,
        field: 'generationParams.topP',
        message: `topP must be a finite number between ${GENERATION_TOP_P_MIN} and ${GENERATION_TOP_P_MAX}.`,
      };
    }
    out.topP = src.topP;
  }
  if (src.maxOutputTokens !== undefined && src.maxOutputTokens !== null) {
    if (
      typeof src.maxOutputTokens !== 'number' ||
      !Number.isInteger(src.maxOutputTokens) ||
      src.maxOutputTokens < GENERATION_MAX_OUTPUT_TOKENS_MIN
    ) {
      return {
        ok: false,
        field: 'generationParams.maxOutputTokens',
        message: `maxOutputTokens must be a positive integer (>= ${GENERATION_MAX_OUTPUT_TOKENS_MIN}).`,
      };
    }
    out.maxOutputTokens = src.maxOutputTokens;
  }
  return {
    ok: true,
    value:
      out.temperature !== undefined || out.topP !== undefined || out.maxOutputTokens !== undefined
        ? out
        : undefined,
  };
}

export function normalizeGenerationParams(raw: unknown): ModelGenerationParams | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  const out: ModelGenerationParams = {};
  if (
    typeof src.temperature === 'number' &&
    Number.isFinite(src.temperature) &&
    src.temperature >= GENERATION_TEMPERATURE_MIN &&
    src.temperature <= GENERATION_TEMPERATURE_MAX
  ) {
    out.temperature = src.temperature;
  }
  if (
    typeof src.topP === 'number' &&
    Number.isFinite(src.topP) &&
    src.topP >= GENERATION_TOP_P_MIN &&
    src.topP <= GENERATION_TOP_P_MAX
  ) {
    out.topP = src.topP;
  }
  if (
    typeof src.maxOutputTokens === 'number' &&
    Number.isInteger(src.maxOutputTokens) &&
    src.maxOutputTokens >= GENERATION_MAX_OUTPUT_TOKENS_MIN
  ) {
    out.maxOutputTokens = src.maxOutputTokens;
  }
  return out.temperature !== undefined || out.topP !== undefined || out.maxOutputTokens !== undefined
    ? out
    : undefined;
}

export function resolveEffectiveGenerationParams(
  ...layers: ReadonlyArray<ModelGenerationParams | undefined>
): ModelGenerationParams | undefined {
  const out: ModelGenerationParams = {};
  for (const layer of layers) {
    const clean = normalizeGenerationParams(layer);
    if (!clean) continue;
    if (out.temperature === undefined && clean.temperature !== undefined) out.temperature = clean.temperature;
    if (out.topP === undefined && clean.topP !== undefined) out.topP = clean.topP;
    if (out.maxOutputTokens === undefined && clean.maxOutputTokens !== undefined) {
      out.maxOutputTokens = clean.maxOutputTokens;
    }
  }
  return out.temperature !== undefined || out.topP !== undefined || out.maxOutputTokens !== undefined
    ? out
    : undefined;
}

export interface WireApiKeyFailureInfo {
  apiKey: string;
  statusCode: number;
  retryAfterMs?: number;
  quotaExhausted?: boolean;
}

export interface WireTurnRequest {
  endpointBase: string;
  apiKey: string;
  /** Optional ordered candidate keys for round-robin rotation and HTTP 401/429 failover. */
  apiKeyPool?: readonly string[];
  /** Optional callback invoked when a candidate key fails with HTTP 401 or 429 before first delta. */
  onApiKeyFailure?: (info: WireApiKeyFailureInfo) => void;
  sessionId: string;
  model: ModelDescriptor;
  protocolOverride?: WireProtocol;
  effort?: ReasoningEffort;
  systemBlocks: string[];
  messages: WireConversationMessage[];
  tools: WireToolSchema[];
  temperature?: number;
  topP?: number;
  maxOutputTokens?: number;
  generationParams?: ModelGenerationParams;
  extraHeaders?: Record<string, string>;
  gatewayAdapter?: GatewayModelAdapter;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  onEvent?: (event: WireStreamEvent) => void;
}

export interface WireTurnResult {
  ok: boolean;
  protocolUsed: WireProtocol;
  stopReason: WireStopReason;
  text: string;
  thinking: string;
  thinkingSignature?: string;
  redactedThinking?: string;
  thinkingBlocks?: WireThinkingBlock[];
  toolCalls: WireToolCall[];
  resolvedModel: string;
  resolvedProvider: string;
  ttftMs: number;
  usage: WireTokenUsage;
  errorMessage?: string;
  /** The connection dropped after output started; `text` holds only what arrived. */
  streamInterrupted?: boolean;
}

export type WireStreamFn = (request: WireTurnRequest) => Promise<WireTurnResult>;

export interface WorkspaceFileEntry {
  path: string;
  sizeBytes: number;
  updatedAt: string;
  lineCount?: number;
}

export interface WorkspaceReadResult {
  ok: boolean;
  path: string;
  content: string;
  totalLines: number;
  returnedLines: number;
  startLine: number;
  endLine: number;
  truncated: boolean;
  nextOffsetLine?: number;
  /** Resume on startLine at this zero-based UTF-8 byte offset instead of skipping to the next line. */
  nextOffsetByte?: number;
  lineEnding: 'LF' | 'CRLF';
  readToken: string;
  hashlineFormatted?: string;
  notFound?: boolean;
  error?: string;
}

export interface WorkspaceWriteResult {
  ok: boolean;
  path: string;
  bytesWritten: number;
  created: boolean;
  lineEnding: 'LF' | 'CRLF';
  diffStat: { additions: number; deletions: number; patch: string };
  nextReadToken: string;
  error?: string;
}

export interface WorkspaceEditHunk {
  oldText: string;
  newText: string;
  replaceAll?: boolean;
}

export interface WorkspaceEditInput {
  path: string;
  signal?: AbortSignal;
  oldText?: string;
  newText?: string;
  replaceAll?: boolean;
  edits?: WorkspaceEditHunk[];
  startAnchor?: string;
  endAnchor?: string;
  readToken?: string;
}

export interface WorkspaceEditResult {
  ok: boolean;
  path: string;
  lineEndingPreserved: 'LF' | 'CRLF';
  diffStat: { additions: number; deletions: number; patch: string };
  nextReadToken?: string;
  freshHashWindow?: string;
  syntaxWarning?: string;
  lineCountWarning?: string;
  error?: string;
}

export interface WorkspaceShellResult {
  ok: boolean;
  command: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  durationMs: number;
  timedOut: boolean;
  treeKilled: boolean;
  windowsHideApplied: boolean;
  error?: string;
}

export interface WorkspaceOperations {
  readonly rootDir: string;
  listFiles(subPath?: string, options?: { includeLineCounts?: boolean }): Promise<WorkspaceFileEntry[]>;
  readFile(params: {
    path: string;
    offsetLine?: number;
    /** Zero-based UTF-8 byte offset within offsetLine for long-line continuations. */
    offsetByte?: number;
    limitLines?: number;
    withHashlines?: boolean;
    forCheckpoint?: boolean;
  }): Promise<WorkspaceReadResult>;
  writeFile(params: {
    path: string;
    content: string;
    readToken?: string;
    signal?: AbortSignal;
  }): Promise<WorkspaceWriteResult>;
  editFile(input: WorkspaceEditInput): Promise<WorkspaceEditResult>;
  deleteFile?(params: {
    path: string;
    readToken?: string;
  }): Promise<{
    ok: boolean;
    path: string;
    existedBefore: boolean;
    beforeContent: string;
    checkpointSkipped?: boolean;
    checkpointSkippedReason?: string;
    error?: string;
  }>;
  execShell(params: {
    command: string;
    cwd?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    onOutputDelta?: (stream: 'stdout' | 'stderr', chunk: string) => void;
  }): Promise<WorkspaceShellResult>;
}

export type CodemodeSandboxRunner = (
  code: string,
  options?: {
    maxToolCalls?: number;
    timeoutMs?: number;
    simulateCrashReplay?: boolean;
    signal?: AbortSignal;
    productionOnly?: boolean;
    readTokensByPath?: Map<string, string>;
    hostHandlers?: ExtendedHostToolHandlers;
    memoryStore?: DeclarativeMemoryStorePort | null;
    sessionId?: string;
  },
) => Promise<CodemodeExecutionResult>;

export interface LiveAgentLoopOptions extends ExtendedHostToolHandlers {
  prompt: string;
  images?: WireImageAttachment[];
  documents?: WireDocumentAttachment[];
  sessionId: string;
  runId?: string;
  turnId?: string;
  model: ModelDescriptor;
  decision: HarnessDecision;
  diy: OsmatDiyProfile;
  streamTurn: WireStreamFn;
  workspace: WorkspaceOperations;
  codemodeRunner?: CodemodeSandboxRunner;
  endpointBase?: string;
  apiKey?: string;
  maxTurns?: number;
  priorEntries?: SessionTreeEntry[];
  permissionPolicy?: PermissionPolicy;
  autoApprove?: AutoApproveSettings;
  subagentDepth?: number;
  readonlySubagent?: boolean;
  /** Limits the run to these tools; everything else is neither offered nor executed. */
  allowedToolNames?: ReadonlySet<string>;
  sessionAllowedTools?: string[];
  getSessionAllowedTools?: () => readonly string[] | ReadonlySet<string>;
  onAllowToolInSession?: (toolName: string) => void;
  availableModels?: ModelDescriptor[];
  /** Reports whether the main loop can accept live images after DAG model selection. */
  onSteerImagesReady?: (allowed: boolean) => void;
  keepRecentTokens?: number;
  contextPolicy?: ContextPolicy;
  activeLeafId?: string | null;
  awaitToolApproval?: (req: ToolApprovalRequest) => Promise<ToolApprovalDecision>;
  signal?: AbortSignal;
  onEntry?: (entry: SessionTreeEntry) => void;
  onStreamDelta?: (delta: { kind: 'thinking' | 'text'; text: string; turn: number }) => void;
  onLoopEvent?: (event: RunStreamSseEvent) => void;
  hostHandlers?: ExtendedHostToolHandlers;
  hostCapabilities?: ProductHostCapabilities;
  agentsMdContent?: string;
  startInstruction?: string;
  coordinationContext?: string;
  conversationDate?: string;
  promptCache?: PromptCachePort;
  memoryStore?: DeclarativeMemoryStorePort;
  initialMemory?: Partial<DeclarativeMemoryState>;
  skillsRegistry?: SkillsRegistryPort;
  initialSkills?: SkillDocument[];
  initialTodos?: TodoChecklistItem[];
  strengthProfile?: ModelStrengthProfile;
  generationParams?: ModelGenerationParams;
  tieredTools?: boolean;
  webSearchMode?: WebSearchMode;
  extraTools?: WireToolSchema[];
  extraToolExecutor?: (
    call: WireToolCall,
    options?: { signal?: AbortSignal },
  ) => Promise<{ ok: boolean; content: string; isError?: boolean } | null>;
  /** Optional host-injected lifecycle hook runner (`PreToolUse`, `PostToolUse`, `TaskStart`, `TaskComplete`). */
  hookRunner?: AgentHookRunner;
  prefetchDrainTimeoutMs?: number;
}

export type WebSearchMode = 'off' | 'auto' | 'on';

export type WebSearchProviderId = 'auto' | 'searxng' | 'brave' | 'tavily' | 'duckduckgo';

export interface WebSearchSettings {
  defaultProvider: WebSearchProviderId;
  searxngUrl: string;
  braveApiKey: string;
  tavilyApiKey: string;
  maxResults: number;
}

export interface PublicWebSearchSettings {
  defaultProvider: WebSearchProviderId;
  searxngUrl: string;
  braveApiKey: '';
  tavilyApiKey: '';
  hasBraveApiKey: boolean;
  braveApiKeyMasked: string;
  hasTavilyApiKey: boolean;
  tavilyApiKeyMasked: string;
  maxResults: number;
}

export const DEFAULT_WEB_SEARCH_SETTINGS: WebSearchSettings = {
  defaultProvider: 'auto',
  searxngUrl: '',
  braveApiKey: '',
  tavilyApiKey: '',
  maxResults: 6,
};

export function isWebSearchMode(value: unknown): value is WebSearchMode {
  return value === 'off' || value === 'auto' || value === 'on';
}

export function isWebSearchProviderId(value: unknown): value is WebSearchProviderId {
  return value === 'auto' || value === 'searxng' || value === 'brave' || value === 'tavily' || value === 'duckduckgo';
}

export function clampWebSearchMaxResults(value: unknown, fallback = DEFAULT_WEB_SEARCH_SETTINGS.maxResults): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : Number.NaN;
  if (!Number.isFinite(n)) return Math.max(1, Math.min(12, Math.floor(fallback)));
  return Math.max(1, Math.min(12, Math.floor(n)));
}

export interface LiveAgentLoopResult {
  ok: boolean;
  usedLiveWire: boolean;
  protocolUsed: WireProtocol;
  turnsExecuted: number;
  resolvedModel: string;
  resolvedProvider: string;
  ttftMs: number;
  totalUsage: WireTokenUsage;
  lastTurnUsage?: WireTokenUsage;
  entries: SessionTreeEntry[];
  compactionsTriggered: number;
  guardsTriggered: string[];
  workspaceFilesModified: string[];
  errorMessage?: string;
  compiledPrompt?: CompiledSystemPrompt;
  todos?: TodoChecklistItem[];
  checkpoints?: FileCheckpointRecord[];
  memoryState?: DeclarativeMemoryState;
  pausedForApproval?: {
    toolCallId: string;
    code: string;
    reason: string;
  };
}

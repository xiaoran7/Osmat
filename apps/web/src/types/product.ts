/**
 * Osmat v2.1.0 Frontend Product Types & Store Contracts (`product.ts`).
 * Author: Tanner
 */
import type {
  AssistantPersona,
  AutoApproveSettings, CompiledSystemPrompt, DagNodeState, DeclarativeMemoryState, EmbeddedAgentDescriptor, ExecutionPlane,
  FileCheckpointRecord, HarnessMode, HookCreateInput, HookPatchInput, HooksSummary, HookTrustInput, MemoryMutationResult, MemoryTargetFile,
  ModelDescriptor, ModelGenerationParams, ModelStrengthProfile, NativeShizukuLiveStatus, PermissionPolicy, PersistentChatSession, ProductHostCapabilities,
  ProjectRuleCreateInput, ProjectRulePatchInput, ProjectRulesSummary, PromptSnippet, PublicWebSearchSettings, ReasoningEffort,
  RunErrorCode, SessionGroup, SkillCategory, SkillDocument, SlashCommandDocument, TerminalEngineKind, TerminalExecResult, TodoChecklistItem,
  TurnRestoreMode, TurnRestoreResponse, WebSearchMode,
  WireDocumentAttachment, WireImageAttachment, WireTokenUsage, WorkspaceBrowseResult, WorkspaceDirectoryEntry, WorkspaceTreeFileItem,
} from '@osmat/protocol';
import type { SessionExportAction } from '../lib/sessionExport';
import type { QueuedFollowUpItem } from '../state/productSessionTree';
import type { ModelProviderProfile, ModelProviderProfilePatch } from '../state/modelProviderProfiles';
import type { WebSearchSettingsPatch } from '../state/webSearchSettings';

export type { QueuedFollowUpItem, ModelProviderProfile, ModelProviderProfilePatch, WebSearchSettingsPatch };

export type MainPageId = 'chat' | 'terminal' | 'prompts' | 'devices';
export type RightSidebarTabId = 'host' | 'collab' | 'team' | 'board' | 'review' | 'files' | 'prompts' | 'snippets' | 'devices' | 'steps' | 'sidechat' | 'subagents';
export type SessionFilterKind = 'all' | 'pinned' | 'archived';
export type ConnectionRuntimeMode = 'server-hub' | 'android-standalone' | 'browser-local' | 'platform-gateway';
export type ProductEffortLevel = ReasoningEffort | '';

export interface UseProductStoreOptions {
  onOpenModelSettings?: () => void;
  onOpenSettings?: (category: string, subView?: string) => void;
  initialLocalSessionId?: string | null;
  suggestedReplies?: boolean;
}

export type ShizukuControlAction =
  | 'request-permission' | 'open-app' | 'open-wireless-adb' | 'self-check'
  | 'arm' | 'disarm' | 'observe' | 'act' | 'launch';

export type TermuxControlAction = 'status' | 'open-app' | 'exec';

export interface OsmatHomeMetadata {
  rootDir: string;
  configFile: string;
  memoryDir: string;
  skillsDir: string;
  memoryPrivacy: 'file-only';
  initialized: boolean;
}

export interface ProductSettingsState {
  startInstruction: string;
  defaultModelId: string;
  defaultHarnessMode: HarnessMode;
  defaultExecutionPlane: ExecutionPlane;
  upstreamBaseUrl: string;
  upstreamApiKey: string;
  hasUpstreamApiKey?: boolean;
  upstreamApiKeyMasked?: string;
  modelProfiles?: ModelProviderProfile[];
  activeModelProfileId?: string;
  agentHubBaseUrl?: string;
  agentHubToken?: string;
  hasAgentHubAuth?: boolean;
  agentHubTokenMasked?: string;
  agentHubAuthFingerprint?: string;
  sidebarPages: MainPageId[];
  smartPcActiveMute?: boolean;
  fcmEnabled?: boolean;
  notificationsEnabled?: boolean;
  notifyReplies?: boolean;
  notifyErrors?: boolean;
  notifyApprovals?: boolean;
  autoApprove?: AutoApproveSettings;
  sessionGroups?: SessionGroup[];
  promptSnippets?: PromptSnippet[];
  webSearch?: PublicWebSearchSettings;
  assistantPersonas?: AssistantPersona[];
}

export type ProductSettingsPatch = Omit<Partial<ProductSettingsState>, 'modelProfiles' | 'webSearch'> & {
  modelProfiles?: ModelProviderProfilePatch[];
  webSearch?: WebSearchSettingsPatch;
  clearUpstreamApiKey?: boolean;
  clearAgentHubToken?: boolean;
  clearAgentHubCookie?: boolean;
  clearBraveApiKey?: boolean;
  clearTavilyApiKey?: boolean;
};

export type LastRunOutcome = 'completed' | 'aborted' | 'detached' | 'error';

export interface ActiveStreamingRun {
  runId: string;
  submittedEntryId?: string;
  /** Immutable per-manual-submission viewport trigger; preserved across `run_start` ID reconciliation. */
  submissionToken?: string;
  sessionId: string;
  startedAtMs: number;
  thinkingText: string;
  assistantText: string;
  activeTools: Array<{
    id: string;
    name: string;
    status: 'running' | 'completed' | 'failed' | 'blocked';
    summary?: string;
  }>;
  todos: TodoChecklistItem[];
  liveDagNodes?: DagNodeState[];
}

export interface CompareTargetLiveState {
  runId: string;
  modelId: string;
  resolvedModel?: string;
  targetIndex: number;
  status: 'streaming' | 'completed' | 'failed' | 'aborted';
  entryId?: string | null;
  thinkingText: string;
  assistantText: string;
  activeTools: ActiveStreamingRun['activeTools'];
  errorMessage?: string;
  errorCode?: RunErrorCode;
  startedAtMs: number;
  durationMs: number | null;
  ttftMs: number | null;
  usage: WireTokenUsage | null;
}

export interface ActiveCompareRun {
  compareGroupId: string;
  sessionId: string;
  userEntryId: string;
  prompt: string;
  images?: WireImageAttachment[];
  startedAtMs: number;
  targets: CompareTargetLiveState[];
}

export interface SendComparePromptOptions {
  alreadyExpanded?: boolean;
  overrideText?: string;
  targetSessionId?: string;
  sharedUserEntryId?: string;
  compareGroupId?: string;
  images?: WireImageAttachment[];
  onAccepted?: () => void;
}

export interface RetryCompareTargetParams {
  sessionId: string;
  userEntryId: string;
  modelId: string;
  compareGroupId?: string;
  prompt?: string;
  images?: WireImageAttachment[];
}

export interface QuotedSnippet {
  id: string;
  label: string;
  text: string;
}

export interface ComposerImageAttachment {
  id: string;
  name: string;
  mediaType: WireImageAttachment['mediaType'];
  dataBase64: string;
  sizeBytes: number;
}

export interface ComposerDocumentAttachment {
  id: string;
  name: string;
  mediaType: WireDocumentAttachment['mediaType'];
  dataBase64: string;
  sizeBytes: number;
  extractedText?: string;
}

export interface ProductToast {
  id: string;
  message: string;
  actionLabel?: string;
  onAction?: () => void;
}

export interface TerminalHistoryItem {
  id: string;
  engine: TerminalEngineKind;
  command: string;
  cwd: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  timestamp: string;
}

export interface PendingRuntimeApproval {
  id: string;
  submitting?: 'allow' | 'session' | 'decline';
  failed?: boolean;
  approvalId?: string;
  runId: string;
  sessionId: string;
  toolName: string;
  title: string;
  detail: string;
  risk: string;
  code?: string;
  input?: Record<string, unknown>;
}

export interface ScopedQueuedPrompt {
  sessionId: string;
  text: string;
}

export interface SearchJumpTarget {
  sessionId: string;
  entryId: string;
  query?: string;
}

export interface BootstrapRefreshResult {
  ok: boolean;
  models: readonly ModelDescriptor[];
}

export type WorkspaceGitRefreshResult =
  | { ok: true; workspace: WorkspaceDirectoryEntry }
  | { ok: false; error: string; aborted: boolean };

export interface OsmatProductStore {
  promptSuggestion?: import('../lib/promptSuggestion').NativePromptSuggestion;
  clearPromptSuggestion?: () => void;
  // Navigation & Chrome
  activePage: MainPageId;
  setActivePage: (page: MainPageId) => void;
  sidebarCollapsed: boolean;
  toggleSidebarCollapsed: () => void;
  sidebarWidth: number;
  setSidebarWidth: (width: number) => void;
  drawerOpen: boolean;
  setDrawerOpen: (open: boolean) => void;
  rightSidebarOpen: boolean;
  setRightSidebarOpen: (open: boolean) => void;
  rightSidebarWidth?: number;
  setRightSidebarWidth?: (width: number) => void;
  rightSidebarTab: RightSidebarTabId;
  subagentParentKey?: string;
  openContextSidebar: (tab: RightSidebarTabId, parentKey?: string) => void;
  commandPaletteOpen: boolean;
  setCommandPaletteOpen: (open: boolean) => void;
  checkpointsModalOpen: boolean;
  setCheckpointsModalOpen: (open: boolean) => void;
  settingsOpen: boolean;
  setSettingsOpen: (open: boolean) => void;
  launchModalOpen: boolean;
  setLaunchModalOpen: (open: boolean) => void;
  findInChatOpen: boolean;
  setFindInChatOpen: (open: boolean) => void;
  findInChatQuery: string;
  setFindInChatQuery: (query: string) => void;

  // Connection, Embedded AgentHub, Workspaces & Processes
  serverVersion: string;
  connectionMode: ConnectionRuntimeMode;
  connectionLabel: string;
  gatewayBaseUrl: string;
  saveGatewayBaseUrl: (url: string) => Promise<void>;
  hostCapabilities: ProductHostCapabilities;
  osmatHome?: OsmatHomeMetadata | null;
  models: ModelDescriptor[];
  magpieConnected: boolean;
  bootstrapped?: boolean;
  refreshBootstrap: () => Promise<BootstrapRefreshResult | void>;
  agents: EmbeddedAgentDescriptor[];
  selectedAgentId: string;
  setSelectedAgentId: (agentId: string) => void;
  selectedAssistantId?: string;
  setSelectedAssistantId?: (assistantId: string) => void;
  workspaces: WorkspaceDirectoryEntry[];
  selectedWorkspacePath: string;
  selectWorkspacePath: (path: string, signal?: AbortSignal) => Promise<{ ok: boolean; error?: string }>;
  refreshWorkspaceGit?: (path?: string, signal?: AbortSignal) => Promise<WorkspaceGitRefreshResult>;
  browseWorkspaceDir: (path?: string, signal?: AbortSignal) => Promise<WorkspaceBrowseResult>;
  listWorkspaceTree: (subPath?: string, opts?: { recursive?: boolean; workspacePath?: string; onTruncated?: (truncated: boolean) => void; signal?: AbortSignal; throwOnError?: boolean }) => Promise<WorkspaceTreeFileItem[]>;
  readWorkspaceFile: (relPath: string, signal?: AbortSignal) => Promise<{ ok: boolean; path: string; content: string; truncated: boolean }>;
  refreshAgentHub: (force?: boolean) => Promise<void>;

  // Sessions
  sessions: PersistentChatSession[];
  sessionsUnavailable?: boolean;
  sessionHistory?: 'loading' | 'failed';
  activeSessionPagination?: import('../state/productSessionPagination').SessionPaginationState | null;
  loadOlderHistory?: (sessionId?: string) => Promise<boolean>;
  refreshContextSummary?: (sessionId?: string) => Promise<boolean>;
  loadFullHistory?: (sessionId?: string) => Promise<PersistentChatSession | null>;
  activeSessionId: string;
  localNavigationSeq?: number;
  persistedLocalSessionId?: string | null;
  activeSession: PersistentChatSession | null;
  sessionFilter: SessionFilterKind;
  setSessionFilter: (filter: SessionFilterKind) => void;
  sessionSearchQuery: string;
  setSessionSearchQuery: (query: string) => void;
  selectSession: (id: string) => void;
  openWelcome: () => void;
  createNewSession: (opts?: {
    title?: string;
    workspacePath?: string;
    agentId?: string;
    assistantId?: string;
    assistantInstruction?: string;
    strengthProfile?: ModelStrengthProfile;
    modelId?: string;
    harnessMode?: HarnessMode;
    executionPlane?: ExecutionPlane;
    initialPrompt?: string;
  }) => Promise<string | null>;
  renameSession: (id: string, title: string) => Promise<void>;
  applySessionPatch?: (
    id: string,
    updated: PersistentChatSession,
    fields?: Partial<Omit<PersistentChatSession, 'sessionId' | 'entries'>>,
  ) => void;
  togglePinSession: (id: string) => Promise<void>;
  archiveSession: (id: string, archived?: boolean, fromMirror?: boolean) => Promise<boolean>;
  assignSessionGroup?: (id: string, groupId: string | null, opts?: { silent?: boolean }) => Promise<boolean>;
  deleteSession: (id: string, opts?: { silent?: boolean }) => Promise<boolean>;
  branchFromEntry: (sessionId: string, entryId: string) => Promise<void>;
  forkSession?: (opts: import('../state/productBranchSwitcher').ForkSessionOptions) => Promise<PersistentChatSession | null>;
  switchSessionBranchLeaf?: (sessionId: string, leafId: string) => Promise<boolean | void>;
  searchJumpTarget?: SearchJumpTarget | null;
  clearSearchJumpTarget?: () => void;
  jumpToSessionEntry?: (sessionId: string, entryId?: string, query?: string) => Promise<void>;
  exportSessionMarkdown: (sessionId: string) => Promise<void>;
  exportSession?: (sessionId: string, action: SessionExportAction) => Promise<void>;

  // Composer, Tiering, Streaming, Steer & Quotes
  selectedModelId: string;
  setSelectedModelId: (modelId: string) => void;
  strengthProfile: ModelStrengthProfile;
  setStrengthProfile: (profile: ModelStrengthProfile) => void;
  harnessMode: HarnessMode;
  setHarnessMode: (mode: HarnessMode) => void;
  permissionPolicy?: PermissionPolicy | null;
  setPermissionPolicy?: (policy: PermissionPolicy | null) => void;
  executionPlane: ExecutionPlane;
  setExecutionPlane: (plane: ExecutionPlane) => void;
  effortLevel: ProductEffortLevel;
  setEffortLevel: (level: ProductEffortLevel) => void;
  generationParams?: ModelGenerationParams;
  setGenerationParams?: (params: ModelGenerationParams | undefined) => void;
  composerText: string;
  setComposerText: (text: string) => void;
  quotes: QuotedSnippet[];
  addQuote: (label: string, text: string) => void;
  removeQuote: (id: string) => void;
  clearQuotes: (scopeSessionId?: string, onlyIds?: ReadonlyArray<string>) => void;
  attachedImages?: ComposerImageAttachment[];
  addImageAttachments?: (images: ComposerImageAttachment[]) => void;
  removeImageAttachment?: (id: string) => void;
  clearImageAttachments?: (scopeSessionId?: string, onlyIds?: ReadonlyArray<string>) => void;
  attachedDocuments?: ComposerDocumentAttachment[];
  addDocumentAttachments?: (documents: ComposerDocumentAttachment[]) => void;
  removeDocumentAttachment?: (id: string) => void;
  clearDocumentAttachments?: (scopeSessionId?: string, onlyIds?: ReadonlyArray<string>) => void;
  streamingRun: ActiveStreamingRun | null;
  compareModelIds?: string[];
  setCompareModelIds?: (modelIds: string[]) => void;
  activeCompareRun?: ActiveCompareRun | null;
  sendComparePrompt?: (modelIds: string[], opts?: SendComparePromptOptions) => Promise<boolean>;
  abortCompareTarget?: (runId: string) => Promise<void>;
  abortCompareGroup?: (compareGroupId?: string) => Promise<void>;
  retryCompareTarget?: (params: RetryCompareTargetParams) => Promise<boolean>;
  lastRunAborted?: boolean;
  lastRunOutcome?: LastRunOutcome;
  queuedPrompt: string | null;
  queuedPromptEntry?: ScopedQueuedPrompt | null;
  queuedPrompts?: QueuedFollowUpItem[];
  sendPrompt: (
    overrideText?: string,
    targetSessionId?: string,
    opts?: {
      alreadyExpanded?: boolean;
      images?: WireImageAttachment[];
      documents?: WireDocumentAttachment[];
      truncateBeforeEntryId?: string;
      branchParentId?: string | null;
      modelId?: string;
      persistModel?: boolean;
      onAccepted?: () => void;
    },
  ) => Promise<boolean>;
  steerActiveRun: (
    text: string,
    images?: WireImageAttachment[],
    opts?: { queuedId?: string; targetSessionId?: string; documents?: WireDocumentAttachment[]; onAccepted?: () => void },
  ) => Promise<boolean>;
  enqueuePrompt: (text: string, targetSessionId?: string, images?: WireImageAttachment[], documents?: WireDocumentAttachment[]) => void;
  removeQueuedPrompt?: (itemId: string) => void;
  editQueuedPrompt?: (itemId: string) => boolean | void;
  promoteQueuedPromptToSteer?: (itemId: string) => Promise<void>;
  abortRun: () => Promise<void>;
  pendingApproval: PendingRuntimeApproval | null;
  pendingApprovals: PendingRuntimeApproval[];
  resolvePendingApproval: (approved: boolean, allowInSession?: boolean, targetApprovalId?: string) => Promise<void>;
  retryLastTurn?: () => Promise<boolean>;
  regenerateFromEntry?: (assistantEntryId: string, opts?: { modelId?: string }) => Promise<boolean>;
  editUserEntryAndRerun?: (userEntryId: string, nextText: string) => Promise<boolean>;

  // Checkpoints
  checkpoints: FileCheckpointRecord[];
  rollbackCheckpoint: (checkpointId: string) => Promise<void>;
  previewTurnRestore?: (
    sessionId: string,
    turnId: string,
    mode?: TurnRestoreMode,
    signal?: AbortSignal,
  ) => Promise<TurnRestoreResponse>;
  restoreTurn?: (
    sessionId: string,
    turnId: string,
    mode: TurnRestoreMode,
    previewToken?: string,
  ) => Promise<TurnRestoreResponse>;

  // Prompt, Skills & Memory
  settings: ProductSettingsState;
  updateSettings: (patch: ProductSettingsPatch, opts?: { silent?: boolean }) => Promise<boolean>;
  webSearchMode?: WebSearchMode;
  setWebSearchMode?: (mode: WebSearchMode) => void;
  openWebSearchSettings?: () => void;
  compiledPrompt: CompiledSystemPrompt | null;
  refreshCompiledPrompt: (invalidate?: boolean) => Promise<void>;
  memory: DeclarativeMemoryState;
  mutateMemory: (params: {
    action: 'add' | 'patch' | 'remove';
    target: MemoryTargetFile;
    content?: string;
    oldText?: string;
  }) => Promise<MemoryMutationResult>;
  skills: SkillDocument[];
  toggleSkill: (id: string, enabled: boolean) => Promise<void>;
  createSkill: (input: {
    name: string;
    category: SkillCategory;
    summary: string;
    content: string;
    autoLoad?: boolean;
  }) => Promise<{ ok: boolean; error?: string }>;
  patchSkill: (id: string, patch: Partial<SkillDocument>) => Promise<{ ok: boolean; error?: string }>;
  deleteSkill: (id: string) => Promise<{ ok: boolean; error?: string }>;
  commands?: SlashCommandDocument[];
  refreshCommands?: () => Promise<{ ok: boolean } | void>;
  createCommand?: (input: { id: string; description?: string; body: string }) => Promise<{ ok: boolean; error?: string }>;
  patchCommand?: (id: string, patch: { description?: string; body?: string }) => Promise<{ ok: boolean; error?: string }>;
  deleteCommand?: (id: string) => Promise<{ ok: boolean; error?: string }>;
  rulesSummary?: ProjectRulesSummary;
  refreshRules?: () => Promise<void>;
  createRule?: (input: ProjectRuleCreateInput) => Promise<{ ok: boolean; error?: string }>;
  patchRule?: (input: ProjectRulePatchInput) => Promise<{ ok: boolean; error?: string }>;
  deleteRule?: (id: string) => Promise<{ ok: boolean; error?: string }>;
  hooksSummary?: HooksSummary;
  refreshHooks?: () => Promise<{ ok: boolean; error?: string }>;
  createHook?: (input: HookCreateInput) => Promise<{ ok: boolean; error?: string }>;
  patchHook?: (input: HookPatchInput) => Promise<{ ok: boolean; error?: string }>;
  deleteHook?: (id: string) => Promise<{ ok: boolean; error?: string }>;
  trustHook?: (input: HookTrustInput) => Promise<{ ok: boolean; error?: string }>;

  // Built-in Terminal, Shizuku, Termux & Media
  terminalEngine: TerminalEngineKind;
  setTerminalEngine: (engine: TerminalEngineKind) => void;
  terminalCwd: string;
  terminalBusy: boolean;
  terminalHistory: TerminalHistoryItem[];
  commandHistoryRing: string[];
  execTerminalCommand: (command: string, engineOverride?: TerminalEngineKind) => Promise<TerminalExecResult>;
  cancelTerminalCommand: () => void;
  clearTerminalHistory: () => void;
  sendTerminalToChat: (item: TerminalHistoryItem) => void;
  androidStatus: Record<string, unknown> | null;
  applyShizukuSnapshot?: (snapshot: NativeShizukuLiveStatus) => void;
  refreshAndroidStatus: () => Promise<void>;
  invokeShizukuAction: (action: ShizukuControlAction, payload?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  invokeTermuxAction: (action: TermuxControlAction, payload?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  invokeMediaAction: (action: string) => Promise<Record<string, unknown>>;

  // Toasts
  toasts: ProductToast[];
  pushToast: (message: string, actionLabel?: string, onAction?: () => void) => void;
  dismissToast: (id: string) => void;
  pauseToast?: (id: string) => void;
  resumeToast?: (id: string) => void;
}

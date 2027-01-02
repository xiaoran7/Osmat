/**
 * Osmat v2.6.5 — Android :4391 Loopback Auth Cache, URL Token Scrubbing & Session/Payload Adapters (`productAndroidBridge.ts`).
 * Extracted from `productSseClient.ts` & `productApiClient.ts` to keep single-file sizes clean while providing full
 * `android-standalone` feature parity without affecting desktop `server-hub` or `browser-local` flows.
 * Author: Tanner
 */
import { parseDiscoveredModelsPayload } from '@osmat/plugins/model-discovery-pipeline';
import { isHarnessMode, isModelStrengthProfile, isPermissionPolicy, isReasoningEffort, normalizeGenerationParams, truncateSessionTreeEntries } from '@osmat/protocol';
import type {
  DeclarativeMemoryState, EmbeddedAgentDescriptor, ExecutionPlane, FileCheckpointRecord,
  GatewayModelAdapter, HarnessMode, ModelDescriptor, ModelGenerationParams, ModelStrengthProfile, NativeShizukuLiveStatus,
  NativeTermuxLiveStatus, PermissionPolicy, PersistentChatSession, ProductHostCapabilities, ResolvedHarnessMode,
  SessionEntryKind, SessionTreeEntry, SkillDocument, TerminalEngineKind, TerminalExecResult,
  TodoChecklistItem, TodoChecklistStatus, WireImageAttachment, WorkspaceDirectoryEntry,
} from '@osmat/protocol';
import type {
  ConnectionRuntimeMode, OsmatHomeMetadata, ProductSettingsPatch, ProductSettingsState,
} from '../types/product';
import {
  compactSessionsForQuota,
  isDefaultSessionTitle,
  isQuotaExceededError,
  normalizeSessionRecord,
  normalizeSessionsList,
  onLocalStorageQuotaWarning,
  OSMAT_LOCAL_STORAGE_QUOTA_EVENT,
  writeLocalJsonWithRecovery,
  type LocalJsonWriteOptions,
  type LocalJsonWriteResult,
  type LocalJsonWriteStatus,
  type LocalStorageQuotaWarningDetail,
  type SessionCompactionResult,
} from './localStorageRecovery';

export {
  compactSessionsForQuota,
  isDefaultSessionTitle,
  isQuotaExceededError,
  normalizeSessionRecord,
  normalizeSessionsList,
  onLocalStorageQuotaWarning,
  OSMAT_LOCAL_STORAGE_QUOTA_EVENT,
  type LocalJsonWriteOptions,
  type LocalJsonWriteResult,
  type LocalJsonWriteStatus,
  type LocalStorageQuotaWarningDetail,
  type SessionCompactionResult,
};

export interface ProductBootstrapPayload {
  serverVersion: string;
  connectionMode: ConnectionRuntimeMode;
  connectionLabel: string;
  hubOrigin?: string;
  androidOrigin?: string | null;
  sessions: PersistentChatSession[];
  sessionsUnavailable?: boolean;
  memory: DeclarativeMemoryState;
  skills: SkillDocument[];
  checkpoints: FileCheckpointRecord[];
  settings: ProductSettingsState;
  hostCapabilities: ProductHostCapabilities;
  models: ModelDescriptor[];
  magpieConnected: boolean;
  discoveryErrorCode?: string;
  androidStatus: Record<string, unknown> | null;
  agents: EmbeddedAgentDescriptor[];
  workspaces: WorkspaceDirectoryEntry[];
  osmatHome?: OsmatHomeMetadata | null;
}

export {
  BOOTSTRAP_SWR_KEY,
  bumpBootstrapSwrScopeEpoch,
  clearBootstrapSwrSnapshot,
  getBootstrapSwrScopeEpoch,
  readBootstrapSwrSnapshot,
  resolveBootstrapSwrScopeKey,
  setBootstrapSwrTenantScope,
  writeBootstrapSwrSnapshot,
} from './bootstrapSwrCache';

export const LS_PRODUCT_KEYS = {
  settings: 'osmat.v2.settings',
  sessions: 'osmat.v2.sessions',
  memory: 'osmat.v2.memory',
  skills: 'osmat.v2.skills',
  checkpoints: 'osmat.v2.checkpoints',
  androidOverlay: 'osmat.v2.android-session-meta',
} as const;

export interface AndroidSessionOverlay {
  title?: string;
  pinned?: boolean;
  archived?: boolean;
  groupId?: string | null;
  agentId?: string;
  assistantId?: string | null;
  assistantInstruction?: string | null;
  modelId?: string;
  harnessMode?: HarnessMode;
  permissionPolicy?: PermissionPolicy | null;
  generationParams?: ModelGenerationParams | null;
  executionPlane?: ExecutionPlane;
  strengthProfile?: ModelStrengthProfile;
  workspacePath?: string;
  workspaceLabel?: string;
  entries?: SessionTreeEntry[];
  todos?: TodoChecklistItem[];
  allowedTools?: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function matchesFallbackShape(parsed: unknown, fallback: unknown): boolean {
  if (fallback === null || fallback === undefined) return true;
  if (Array.isArray(fallback)) return Array.isArray(parsed);
  if (typeof fallback === 'object') return isPlainObject(parsed);
  return typeof parsed === typeof fallback;
}

export function readLocalJson<T>(key: string, fallback: T): T {
  if (typeof window === 'undefined') return fallback;
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(key);
  } catch {
    return fallback;
  }
  if (!raw) return fallback;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!matchesFallbackShape(parsed, fallback)) {
      console.warn(`[osmat] Ignored malformed localStorage shape for "${key}"`);
      return fallback;
    }
    return parsed as T;
  } catch {
    console.warn(`[osmat] Ignored invalid localStorage JSON for "${key}"`);
    return fallback;
  }
}

export function sortSessionsList(list: PersistentChatSession[]): PersistentChatSession[] {
  return normalizeSessionsList(list).sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
    const aUpdated = typeof a.updatedAt === 'string' ? a.updatedAt : '';
    const bUpdated = typeof b.updatedAt === 'string' ? b.updatedAt : '';
    return bUpdated > aUpdated ? 1 : bUpdated < aUpdated ? -1 : 0;
  });
}

export function writeLocalJson(key: string, value: unknown, options?: LocalJsonWriteOptions): LocalJsonWriteResult {
  return writeLocalJsonWithRecovery(key, value, options);
}

interface AndroidLoopbackBridge {
  loopbackToken?: string | (() => string);
  getLoopbackToken?: () => string;
}

let cachedUrlLoopbackToken: string | null = null;
let cachedUrlTokenHostKey: string | null = null;
let cachedBridgeRef: AndroidLoopbackBridge | null = null;
let cachedBridgeToken = '';
let cachedDesktopHubToken = '';

export function setDesktopHubToken(token: string | null | undefined): void {
  const next = typeof token === 'string' ? token.trim() : '';
  const changed = next !== cachedDesktopHubToken;
  cachedDesktopHubToken = next;
  if (changed && next && typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    try {
      window.dispatchEvent(new CustomEvent('osmat:hub-token-ready'));
    } catch {
      /* ignore non-DOM environments */
    }
  }
}

export function getDesktopHubToken(): string {
  return cachedDesktopHubToken;
}

export function resetAndroidLoopbackTokenCacheForTest(): void {
  cachedUrlLoopbackToken = null;
  cachedUrlTokenHostKey = null;
  cachedBridgeRef = null;
  cachedBridgeToken = '';
  cachedDesktopHubToken = '';
}

/**
 * Hot-updates the cached Android loopback auth token when `OsmatKeepAliveService` rebinds on
 * the same loopback port, avoiding a disruptive full-page WebView reload white screen.
 */
export function syncAndroidLoopbackTokenFromNative(nextToken: string | null | undefined): void {
  const clean = typeof nextToken === 'string' ? nextToken.trim() : '';
  if (!clean) return;
  const changed = clean !== cachedBridgeToken;
  cachedBridgeToken = clean;
  cachedUrlLoopbackToken = clean;
  if (typeof window !== 'undefined') {
    const bridge = (window as unknown as { OsmatAndroidBridge?: AndroidLoopbackBridge }).OsmatAndroidBridge;
    if (bridge && typeof bridge === 'object') cachedBridgeRef = bridge;
    if (changed && typeof window.dispatchEvent === 'function') {
      try {
        window.dispatchEvent(new CustomEvent('osmat:hub-token-ready'));
      } catch {
        /* ignore non-DOM environments */
      }
    }
  }
}

if (typeof window !== 'undefined') {
  (window as unknown as { __osmatSyncLoopbackToken?: (t: string) => void }).__osmatSyncLoopbackToken =
    syncAndroidLoopbackTokenFromNative;
}

function scrubUrlLoopbackToken(): void {
  if (typeof window === 'undefined') return;
  try {
    const loc = window.location;
    const hist = window.history;
    if (!loc || typeof loc.search !== 'string' || !loc.search.includes('osmat_token')) return;
    if (!hist || typeof hist.replaceState !== 'function') return;
    const params = new URLSearchParams(loc.search);
    if (!params.has('osmat_token')) return;
    params.delete('osmat_token');
    const nextSearch = params.toString();
    const pathname = typeof loc.pathname === 'string' && loc.pathname ? loc.pathname : '/';
    const hash = typeof loc.hash === 'string' ? loc.hash : '';
    hist.replaceState(hist.state, '', `${pathname}${nextSearch ? `?${nextSearch}` : ''}${hash}`);
  } catch {
    /* ignore mock or restricted history environments */
  }
}

export function getAndroidLoopbackToken(forceRefresh = false): string {
  if (typeof window === 'undefined') return '';
  try {
    const bridge = (window as unknown as { OsmatAndroidBridge?: AndroidLoopbackBridge }).OsmatAndroidBridge;
    if (bridge && typeof bridge === 'object') {
      if (!forceRefresh && bridge === cachedBridgeRef && cachedBridgeToken) {
        scrubUrlLoopbackToken();
        return cachedBridgeToken;
      }
      let tok = '';
      if (typeof bridge.getLoopbackToken === 'function') {
        tok = bridge.getLoopbackToken()?.trim() ?? '';
      }
      if (!tok && typeof bridge.loopbackToken === 'function') {
        tok = bridge.loopbackToken()?.trim() ?? '';
      } else if (!tok && typeof bridge.loopbackToken === 'string') {
        tok = bridge.loopbackToken.trim();
      }
      if (tok) {
        const changed = tok !== cachedBridgeToken;
        cachedBridgeRef = bridge;
        cachedBridgeToken = tok;
        scrubUrlLoopbackToken();
        if (forceRefresh && changed && typeof window.dispatchEvent === 'function') {
          try {
            window.dispatchEvent(new CustomEvent('osmat:hub-token-ready'));
          } catch {
            /* ignore non-DOM environments */
          }
        }
        return tok;
      }
    }
  } catch {
    /* ignore */
  }
  try {
    const qTok = new URLSearchParams(window.location?.search ?? '').get('osmat_token')?.trim();
    if (qTok) {
      const rawHost = (window.location?.hostname ?? '').toLowerCase();
      cachedUrlLoopbackToken = qTok;
      cachedUrlTokenHostKey = `${rawHost}:${window.location?.port ?? ''}`;
      scrubUrlLoopbackToken();
      return qTok;
    }
  } catch {
    /* ignore */
  }
  return cachedUrlLoopbackToken ?? '';
}

export function isAndroidLoopbackHostRuntime(): boolean {
  if (typeof window === 'undefined') return false;
  const bridge = (window as unknown as { OsmatAndroidBridge?: unknown }).OsmatAndroidBridge;
  if (bridge && typeof bridge === 'object') return true;
  const rawHost = (window.location?.hostname ?? '').toLowerCase();
  const isLoopbackHost =
    rawHost === '127.0.0.1' || rawHost === 'localhost' || rawHost === '[::1]' || rawHost === '::1';
  const isLoopbackOrMockHost = !rawHost || isLoopbackHost;
  if (window.location?.port === '4391' && isLoopbackOrMockHost) return true;
  try {
    if (isLoopbackHost) {
      if (new URLSearchParams(window.location.search ?? '').has('osmat_token')) return true;
      if (cachedUrlLoopbackToken && cachedUrlTokenHostKey === `${rawHost}:${window.location?.port ?? ''}`) {
        return true;
      }
    }
  } catch {
    /* ignore */
  }
  return false;
}

export function isAndroidLoopbackRequestUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return false;
  const onAndroidHost = isAndroidLoopbackHostRuntime();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'http:') return false;
      const host = parsed.hostname.toLowerCase();
      const isLoopbackHost =
        host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
      if (!isLoopbackHost) return false;
      if (parsed.port === '4391') return true;
      if (
        onAndroidHost &&
        typeof window !== 'undefined' &&
        Boolean(window.location?.port) &&
        parsed.port === window.location.port
      ) {
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }
  return (
    trimmed.startsWith('/') &&
    !trimmed.startsWith('//') &&
    !trimmed.startsWith('/\\') &&
    onAndroidHost
  );
}

export function isDesktopLocalHubRequestUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'http:') return false;
      const host = parsed.hostname.toLowerCase();
      return (host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1') && parsed.port === '4390';
    } catch {
      return false;
    }
  }
  if (typeof window === 'undefined') return false;
  const loc = window.location;
  const onTauri = loc?.hostname === 'tauri.localhost' || loc?.protocol === 'tauri:' || loc?.protocol === 'file:';
  return onTauri && trimmed.startsWith('/') && !trimmed.startsWith('//') && !trimmed.startsWith('/\\');
}

export function resolveLoopbackStreamAuthHeaders(url: string): Record<string, string> {
  if (isAndroidLoopbackRequestUrl(url)) {
    const token = getAndroidLoopbackToken();
    return token ? { 'X-Osmat-Token': token } : {};
  }
  if (!isAndroidLoopbackHostRuntime() && cachedDesktopHubToken && isDesktopLocalHubRequestUrl(url)) {
    return { 'X-Osmat-Token': cachedDesktopHubToken };
  }
  return {};
}

export function withAndroidLoopbackAuth(
  url: string,
  init: RequestInit = {},
  forceRefresh = false,
): RequestInit {
  if (isAndroidLoopbackRequestUrl(url)) {
    const token = getAndroidLoopbackToken(forceRefresh);
    if (!token) return init;
    const headers = new Headers(init.headers);
    if (forceRefresh || !headers.has('X-Osmat-Token')) headers.set('X-Osmat-Token', token);
    return { ...init, headers };
  }
  if (!isAndroidLoopbackHostRuntime() && cachedDesktopHubToken && isDesktopLocalHubRequestUrl(url)) {
    const headers = new Headers(init.headers);
    if (!headers.has('X-Osmat-Token')) headers.set('X-Osmat-Token', cachedDesktopHubToken);
    return { ...init, headers };
  }
  return init;
}

const VALID_EXEC_PLANES = new Set<ExecutionPlane>(['phone-direct-api', 'cloud-hub', 'workstation-remote', 'hybrid-auto']);
const VALID_ENTRY_KINDS = new Set<SessionEntryKind>([
  'system_delta', 'user', 'assistant', 'tool_call', 'tool_result',
  'compaction', 'context_edit', 'mode_handoff', 'approval_gate',
]);

function toIsoTimestamp(value: unknown, fallbackMs: number): string {
  if (typeof value === 'string' && value.trim()) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  return new Date(fallbackMs).toISOString();
}

function parseAndroidStructuredEntries(rawEntries: unknown, sessionId: string, fallbackMs: number): SessionTreeEntry[] {
  if (!Array.isArray(rawEntries)) return [];
  const out: SessionTreeEntry[] = [];
  for (let i = 0; i < rawEntries.length; i += 1) {
    const item = rawEntries[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const rawKind = String(rec.kind ?? '').trim();
    const isThinkingKind = rawKind === 'thinking';
    const kind: SessionEntryKind = isThinkingKind
      ? 'assistant'
      : VALID_ENTRY_KINDS.has(rawKind as SessionEntryKind)
        ? (rawKind as SessionEntryKind)
        : 'assistant';
    const harnessMode: ResolvedHarnessMode =
      isHarnessMode(rec.harnessMode) && rec.harnessMode !== 'auto'
        ? rec.harnessMode
        : 'pi-sovereign';
    const toolStatus =
      rec.toolStatus === 'running' || rec.toolStatus === 'completed' || rec.toolStatus === 'blocked' || rec.toolStatus === 'failed'
        ? rec.toolStatus
        : undefined;
    const thinkingStr = isThinkingKind
      ? String(rec.thinking ?? rec.content ?? '')
      : typeof rec.thinking === 'string' && rec.thinking
        ? rec.thinking
        : undefined;
    const contentStr = isThinkingKind
      ? ''
      : typeof rec.content === 'string'
        ? rec.content
        : undefined;
    out.push({
      id: typeof rec.id === 'string' && rec.id ? rec.id : `${sessionId}_entry_${i}`,
      parentId: typeof rec.parentId === 'string' ? rec.parentId : out.at(-1)?.id ?? null,
      timestamp: toIsoTimestamp(rec.timestamp ?? rec.timestampMs, fallbackMs),
      kind,
      harnessMode,
      ...(typeof rec.modelId === 'string' && rec.modelId ? { modelId: rec.modelId } : {}),
      ...(typeof rec.title === 'string' && rec.title ? { title: rec.title } : {}),
      ...(typeof rec.tokenEstimate === 'number' ? { tokenEstimate: rec.tokenEstimate } : {}),
      ...(contentStr !== undefined ? { content: contentStr } : {}),
      ...(thinkingStr ? { thinking: thinkingStr } : {}),
      ...(typeof rec.toolCallId === 'string' && rec.toolCallId ? { toolCallId: rec.toolCallId } : {}),
      ...(typeof rec.toolName === 'string' && rec.toolName ? { toolName: rec.toolName } : {}),
      ...(rec.toolInput && typeof rec.toolInput === 'object' && !Array.isArray(rec.toolInput)
        ? { toolInput: rec.toolInput as Record<string, unknown> }
        : {}),
      ...(toolStatus ? { toolStatus } : {}),
      ...(typeof rec.isError === 'boolean' ? { isError: rec.isError } : {}),
      ...(Array.isArray(rec.images) ? { images: rec.images as WireImageAttachment[] } : {}),
    });
  }
  return out;
}

function parseAndroidTodos(rawTodos: unknown): TodoChecklistItem[] {
  if (!Array.isArray(rawTodos)) return [];
  const out: TodoChecklistItem[] = [];
  for (let i = 0; i < rawTodos.length; i += 1) {
    const item = rawTodos[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const title = String(rec.title ?? rec.content ?? '').trim();
    if (!title) continue;
    const st = String(rec.status ?? 'pending');
    const status: TodoChecklistStatus = st === 'completed' || st === 'in_progress' ? st : 'pending';
    out.push({ id: String(rec.id ?? `todo_${i + 1}`), title, status });
  }
  return out;
}

export function sliceEntriesByTruncateOpts(
  entries: SessionTreeEntry[],
  opts: { keepCount?: number; beforeEntryId?: string; afterEntryId?: string },
): SessionTreeEntry[] {
  return truncateSessionTreeEntries(entries, opts)?.entries ?? entries.slice();
}

function parseAndroidAllowedTools(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return Array.from(new Set(raw.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean)));
}

export function mapAndroidRecordToSession(
  raw: Record<string, unknown>,
  overlay: Record<string, AndroidSessionOverlay>,
): PersistentChatSession & { entryCount?: number; lastPreview?: string; summaryOnly?: boolean } {
  const sessionId = String(raw.id ?? raw.sessionId ?? `sess_${Date.now()}`);
  const meta = overlay[sessionId] ?? {};
  const createdMs = typeof raw.createdAt === 'number' ? raw.createdAt : Date.now();
  const updatedMs = typeof raw.updatedAt === 'number' ? raw.updatedAt : createdMs;

  const structuredEntries = parseAndroidStructuredEntries(raw.entries, sessionId, updatedMs);
  const rawMsgs = !structuredEntries.length && Array.isArray(raw.messages)
    ? raw.messages.filter((item): item is Record<string, unknown> => !!item && typeof item === 'object') : [];
  const messageId = (index: number) => {
    const id = rawMsgs[index]?.entryId;
    return typeof id === 'string' && id ? id : `${sessionId}_msg_${index}`;
  };
  const legacyEntries: SessionTreeEntry[] = rawMsgs.map((m, idx) => ({
    id: messageId(idx),
    parentId: idx > 0 ? messageId(idx - 1) : null,
    timestamp: toIsoTimestamp(m.timestampMs, updatedMs),
    kind: m.role === 'user' ? 'user' : 'assistant',
    harnessMode: 'pi-sovereign',
    ...(typeof m.thinking === 'string' && m.thinking ? { thinking: m.thinking } : {}),
    content: String(m.content ?? ''),
  }));
  const isSummary = raw.summaryOnly === true || raw.summary === true;
  const entries = isSummary
    ? []
    : structuredEntries.length > 0
      ? structuredEntries
      : meta.entries && meta.entries.length >= legacyEntries.length
        ? meta.entries
        : legacyEntries;

  const structuredTodos = parseAndroidTodos(raw.todos);
  const todos = Array.isArray(raw.todos)
    ? (structuredTodos.length > 0 ? structuredTodos : (structuredEntries.length > 0 ? [] : (meta.todos ?? [])))
    : (meta.todos ?? []);

  const rawTitle = typeof raw.title === 'string' ? raw.title.trim() : '';
  const metaTitle = typeof meta.title === 'string' ? meta.title.trim() : '';
  const isDefaultTitle = (t: string) => !t || t === '新建对话' || t === 'New Session';
  const title = !isDefaultTitle(rawTitle)
    ? rawTitle
    : (!isDefaultTitle(metaTitle) ? metaTitle : (rawTitle || metaTitle || '新建对话'));

  const rawModelId = typeof raw.modelId === 'string' ? raw.modelId.trim() : '';
  const metaModelId = typeof meta.modelId === 'string' ? meta.modelId.trim() : '';
  const modelId = rawModelId || metaModelId;
  const rawHarness = isHarnessMode(raw.harnessMode) ? raw.harnessMode : undefined;
  const rawPerm = isPermissionPolicy(raw.permissionPolicy) ? raw.permissionPolicy : undefined;
  const permissionPolicy = raw.permissionPolicy === null ? undefined : (rawPerm ?? (isPermissionPolicy(meta.permissionPolicy) ? meta.permissionPolicy : undefined));
  const generationParams = raw.generationParams === null
    ? undefined
    : (normalizeGenerationParams(raw.generationParams) ?? normalizeGenerationParams(meta.generationParams));
  const rawPlane = typeof raw.executionPlane === 'string' && VALID_EXEC_PLANES.has(raw.executionPlane as ExecutionPlane)
    ? (raw.executionPlane as ExecutionPlane) : undefined;
  const rawProfile = isModelStrengthProfile(raw.strengthProfile) ? raw.strengthProfile : undefined;
  const strengthProfile = rawProfile ?? meta.strengthProfile;
  const agentId =
    (typeof raw.agentId === 'string' && raw.agentId.trim()) ||
    (typeof meta.agentId === 'string' && meta.agentId.trim()) ||
    undefined;
  const activeLeafId = raw.activeLeafId === null
    ? null
    : (typeof raw.activeLeafId === 'string' && raw.activeLeafId.trim() ? raw.activeLeafId.trim() : undefined);
  const workspacePath =
    (typeof raw.workspacePath === 'string' && raw.workspacePath.trim()) ||
    (typeof meta.workspacePath === 'string' && meta.workspacePath.trim()) ||
    undefined;

  const rawAllowedTools = parseAndroidAllowedTools(raw.allowedTools);
  const allowedTools = rawAllowedTools ?? meta.allowedTools;

  const entryCount = typeof raw.entryCount === 'number' && Number.isFinite(raw.entryCount) ? raw.entryCount : undefined;
  const lastPreview = typeof raw.lastPreview === 'string' ? raw.lastPreview : undefined;

  const rawGroupId = typeof raw.groupId === 'string' && raw.groupId.trim() ? raw.groupId.trim() : undefined;
  const metaGroupId = typeof meta.groupId === 'string' && meta.groupId.trim() ? meta.groupId.trim() : undefined;
  const groupId = raw.groupId === null ? undefined : (rawGroupId ?? metaGroupId);
  return {
    sessionId,
    title,
    pinned: typeof raw.pinned === 'boolean' ? raw.pinned : Boolean(meta.pinned),
    archived: typeof raw.archived === 'boolean' ? raw.archived : Boolean(meta.archived),
    ...(groupId ? { groupId } : {}),
    workspaceLabel: (typeof raw.workspaceLabel === 'string' && raw.workspaceLabel) || (meta.workspaceLabel ?? ''),
    ...(workspacePath ? { workspacePath } : {}),
    ...(agentId ? { agentId } : {}),
    ...(typeof raw.assistantId === 'string' && raw.assistantId.trim() ? { assistantId: raw.assistantId.trim() } : typeof meta.assistantId === 'string' && meta.assistantId.trim() ? { assistantId: meta.assistantId.trim() } : {}),
    ...(typeof raw.assistantInstruction === 'string' && raw.assistantInstruction.trim() ? { assistantInstruction: raw.assistantInstruction } : typeof meta.assistantInstruction === 'string' && meta.assistantInstruction.trim() ? { assistantInstruction: meta.assistantInstruction } : {}),
    ...(strengthProfile ? { strengthProfile } : {}),
    ...(activeLeafId !== undefined ? { activeLeafId } : {}),
    ...(typeof raw.parentSessionId === 'string' && raw.parentSessionId ? { parentSessionId: raw.parentSessionId } : {}),
    ...(typeof raw.branchedFromEntryId === 'string' && raw.branchedFromEntryId ? { branchedFromEntryId: raw.branchedFromEntryId } : {}),
    ...(allowedTools && allowedTools.length > 0 ? { allowedTools } : {}),
    modelId,
    harnessMode: rawHarness ?? meta.harnessMode ?? 'auto',
    ...(permissionPolicy ? { permissionPolicy } : {}),
    effort: isReasoningEffort(raw.effort) ? raw.effort : '',
    ...(generationParams ? { generationParams } : {}),
    executionPlane: rawPlane ?? meta.executionPlane ?? 'phone-direct-api',
    createdAt: toIsoTimestamp(raw.createdAt, createdMs),
    updatedAt: toIsoTimestamp(raw.updatedAt, updatedMs),
    entries,
    todos,
    ...(entryCount !== undefined ? { entryCount } : {}),
    ...(lastPreview !== undefined ? { lastPreview } : {}),
    ...(isSummary ? { summaryOnly: true } : {}),
  };
}

export function syncAndroidSessionOverlay(session: PersistentChatSession): void {
  const overlay = readLocalJson<Record<string, AndroidSessionOverlay>>(LS_PRODUCT_KEYS.androidOverlay, {});
  const cur = overlay[session.sessionId] ?? {};
  overlay[session.sessionId] = {
    ...cur,
    title: session.title,
    pinned: session.pinned,
    archived: session.archived,
    ...(session.groupId ? { groupId: session.groupId } : { groupId: null }),
    ...(session.agentId ? { agentId: session.agentId } : {}),
    ...(session.modelId ? { modelId: session.modelId } : {}),
    harnessMode: session.harnessMode,
    permissionPolicy: session.permissionPolicy ?? null,
    generationParams: normalizeGenerationParams(session.generationParams) ?? null,
    executionPlane: session.executionPlane,
    ...(session.strengthProfile ? { strengthProfile: session.strengthProfile } : {}),
    ...(session.workspacePath !== undefined ? { workspacePath: session.workspacePath } : {}),
    workspaceLabel: session.workspaceLabel,
    todos: session.todos,
  };
  if (session.entries.length > 0) delete overlay[session.sessionId]!.entries;
  if (session.allowedTools && session.allowedTools.length > 0) {
    overlay[session.sessionId]!.allowedTools = [...session.allowedTools];
  } else {
    delete overlay[session.sessionId]!.allowedTools;
  }
  writeLocalJson(LS_PRODUCT_KEYS.androidOverlay, overlay);
}

export function patchAndroidSessionOverlay(
  sessionId: string,
  patch: Partial<AndroidSessionOverlay>,
): Record<string, AndroidSessionOverlay> {
  const overlay = readLocalJson<Record<string, AndroidSessionOverlay>>(LS_PRODUCT_KEYS.androidOverlay, {});
  overlay[sessionId] = { ...(overlay[sessionId] ?? {}), ...patch };
  writeLocalJson(LS_PRODUCT_KEYS.androidOverlay, overlay);
  return overlay;
}

export function removeAndroidSessionOverlay(sessionId: string): void {
  const overlay = readLocalJson<Record<string, AndroidSessionOverlay>>(LS_PRODUCT_KEYS.androidOverlay, {});
  delete overlay[sessionId];
  writeLocalJson(LS_PRODUCT_KEYS.androidOverlay, overlay);
}

export function truncateAndroidSessionOverlay(
  sessionId: string,
  opts: { keepCount?: number; beforeEntryId?: string; afterEntryId?: string },
): void {
  const overlay = readLocalJson<Record<string, AndroidSessionOverlay>>(LS_PRODUCT_KEYS.androidOverlay, {});
  const cur = overlay[sessionId];
  if (!cur || !Array.isArray(cur.entries)) return;
  overlay[sessionId] = { ...cur, entries: sliceEntriesByTruncateOpts(cur.entries, opts) };
  writeLocalJson(LS_PRODUCT_KEYS.androidOverlay, overlay);
}

export interface AndroidProbedModelsParseOptions {
  baseUrl?: string;
  gatewayAdapter?: GatewayModelAdapter;
}

export function parseAndroidProbedModels(
  data: Record<string, unknown> | null,
  options?: AndroidProbedModelsParseOptions,
): ModelDescriptor[] {
  const endpoint =
    typeof data?.endpoint === 'string' && data.endpoint.trim()
      ? data.endpoint.trim()
      : undefined;
  return parseDiscoveredModelsPayload(data, {
    baseUrl: options?.baseUrl || endpoint,
    gatewayAdapter: options?.gatewayAdapter,
  });
}

export function buildAndroidConfigUpdatePayload(
  patch: ProductSettingsPatch,
  nextLocal: ProductSettingsState,
): Record<string, unknown> {
  const { clearUpstreamApiKey, clearAgentHubToken, clearAgentHubCookie, ...restPatch } = patch;
  const payload: Record<string, unknown> = {
    apiBaseUrl: nextLocal.upstreamBaseUrl,
    defaultModel: nextLocal.defaultModelId,
    startInstruction: nextLocal.startInstruction,
    ...(typeof restPatch.agentHubBaseUrl === 'string' ? { agentHubBaseUrl: restPatch.agentHubBaseUrl } : {}),
    ...(Array.isArray(restPatch.modelProfiles) ? { modelProfiles: restPatch.modelProfiles } : {}),
    ...(typeof restPatch.activeModelProfileId === 'string' ? { activeModelProfileId: restPatch.activeModelProfileId } : {}),
    ...(Array.isArray(restPatch.promptSnippets) ? { promptSnippets: nextLocal.promptSnippets ?? [] } : {}),
    ...(Array.isArray(restPatch.assistantPersonas) ? { assistantPersonas: nextLocal.assistantPersonas ?? [] } : {}),
  };
  if (clearUpstreamApiKey) {
    payload.clearApiKey = true;
  } else if (typeof restPatch.upstreamApiKey === 'string' && restPatch.upstreamApiKey.trim()) {
    payload.apiKey = restPatch.upstreamApiKey.trim();
  }
  if (clearAgentHubToken || clearAgentHubCookie) {
    payload.clearAgentHubAuth = true;
  } else if (typeof restPatch.agentHubToken === 'string' && restPatch.agentHubToken.trim()) {
    payload.agentHubToken = restPatch.agentHubToken.trim();
  }
  return payload;
}

export function buildAndroidHostCapabilities(statusData: Record<string, unknown>): {
  workspaceRoot: string;
  hostCapabilities: ProductHostCapabilities;
} {
  const termObj = (statusData.terminal as Record<string, unknown> | undefined) ?? {};
  const workspaceRoot = typeof termObj.workspaceRoot === 'string' ? termObj.workspaceRoot : '';
  return {
    workspaceRoot,
    hostCapabilities: {
      platform: 'android',
      workspaceRoot,
      ...(statusData.shizuku ? { shizuku: statusData.shizuku as NativeShizukuLiveStatus } : {}),
      ...(statusData.termux ? { termux: statusData.termux as NativeTermuxLiveStatus } : {}),
    },
  };
}

export function formatAndroidTerminalExecResult(
  engine: TerminalEngineKind,
  fallbackCwd: string,
  data: Record<string, unknown>,
): TerminalExecResult {
  return {
    ok: Boolean(data.ok),
    engine,
    cwd: String(data.cwd ?? data.workdir ?? fallbackCwd ?? ''),
    exitCode: Number(data.exitCode ?? (data.ok ? 0 : 1)),
    stdout: String(data.stdout ?? ''),
    stderr: String(data.stderr ?? data.error ?? ''),
    durationMs: Number(data.durationMs ?? 0),
    timedOut: Boolean(data.timedOut),
  };
}

export function abortedTerminalExecResult(engine: TerminalEngineKind, cwd: string): TerminalExecResult {
  return { ok: false, engine, cwd, exitCode: 130, stdout: '', stderr: '命令已取消。', durationMs: 0, timedOut: false };
}

export interface ProductTerminalExecParams {
  engine: TerminalEngineKind;
  command: string;
  cwd?: string;
  workspacePath?: string;
  sessionId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export async function runProductTerminalExec(
  params: ProductTerminalExecParams,
  deps: {
    mode: ConnectionRuntimeMode;
    resolveHubApiUrl: (path: string) => string;
    resolveAndroidNativeUrl: (path: string) => string | null;
    fetchJson: (url: string, init?: RequestInit, timeoutMs?: number) => Promise<{ ok: boolean; status: number; data: Record<string, unknown> | null }>;
    jsonPost: (method: string, body: unknown) => RequestInit;
  },
): Promise<TerminalExecResult> {
  const { signal, ...payload } = params;
  const abortedResult = () => abortedTerminalExecResult(params.engine, params.cwd ?? '');
  if (signal?.aborted) return abortedResult();
  const reqInit = (body: unknown): RequestInit => (signal ? { ...deps.jsonPost('POST', body), signal } : deps.jsonPost('POST', body));
  if (deps.mode === 'server-hub') {
    const res = await deps.fetchJson(deps.resolveHubApiUrl('/v1/terminal/exec'), reqInit(payload), params.timeoutMs ?? 25_000);
    if (signal?.aborted) return abortedResult();
    if (res.data && typeof res.data.exitCode === 'number') return res.data as unknown as TerminalExecResult;
  }
  const androidTarget = deps.resolveAndroidNativeUrl(params.engine === 'termux' ? '/v1/android/termux/exec' : '/v1/android/terminal/exec');
  if (androidTarget) {
    const body = params.engine === 'termux'
      ? { command: params.command, workdir: params.cwd, timeoutMs: params.timeoutMs }
      : { command: params.command, sessionId: params.sessionId ?? 'default', engine: params.engine === 'shizuku-shell' ? 'shizuku-shell' : 'posix', timeoutMs: params.timeoutMs };
    const res = await deps.fetchJson(androidTarget, reqInit(body), params.timeoutMs ?? 25_000);
    if (signal?.aborted) return abortedResult();
    if (res.data) return formatAndroidTerminalExecResult(params.engine, params.cwd ?? '', res.data);
  }
  return {
    ok: false, engine: params.engine, cwd: params.cwd || '', exitCode: 127, stdout: '',
    stderr: '尚未连接本机服务或手机端服务，无法执行命令。', durationMs: 0, timedOut: false,
  };
}
